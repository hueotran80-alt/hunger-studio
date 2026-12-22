/**
 * AI Copilot — Live Scene Digest (Track 4.7 upgraded).
 *
 * Pure data / zero dependencies (no `three` import, no DOM):
 * runs identically in bare `node tests/test_scene_digest.mjs`, Workers, and browsers.
 * Supports optional `options.snapshot` from `js/core/scene-intelligence.js` for live
 * SkinnedMesh / InstancedMesh / spatial intelligence cues while keeping pure-JS
 * iterative world-transform traversal and read-only identity fallback when absent.
 */

const HELPER_TYPE = /(Helper|Gizmo|Grid|Axes|Outline|Beacon)/i;

function isHelper(object) {
  if (!object) return true;
  if (object.userData && (object.userData.isLightHelper || object.userData.isHelper || object.userData.excludeFromAgent)) {
    return true;
  }
  return HELPER_TYPE.test(String(object.type || ''));
}

function readTriangles(geometry) {
  if (!geometry) return 0;
  const index = geometry.index;
  if (index && Number.isFinite(index.count)) return Math.floor(index.count / 3);
  const position = geometry.attributes && geometry.attributes.position;
  if (position && Number.isFinite(position.count)) return Math.floor(position.count / 3);
  return 0;
}

function readVertices(geometry) {
  const position = geometry && geometry.attributes && geometry.attributes.position;
  return position && Number.isFinite(position.count) ? position.count : 0;
}

function round(value, digits = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

function materialNameList(material) {
  if (!material) return [];
  const list = Array.isArray(material) ? material : [material];
  return list
    .map((entry) => (entry && entry.name ? String(entry.name) : ''))
    .filter(Boolean);
}

function readLocalSizeFromGeom(object, wm) {
  const geom = object?.geometry;
  if (!geom) return null;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const bb = geom.boundingBox;
  if (bb && bb.min && bb.max) {
    minX = bb.min.x; minY = bb.min.y; minZ = bb.min.z;
    maxX = bb.max.x; maxY = bb.max.y; maxZ = bb.max.z;
  } else {
    const pos = geom.attributes?.position;
    const arr = pos?.array;
    const count = pos?.count || 0;
    if (!arr || count <= 0) return null;
    const step = Math.max(1, Math.floor(count / 512));
    for (let i = 0; i < count; i += step) {
      const o = i * 3;
      const x = arr[o], y = arr[o + 1], z = arr[o + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
  }
  if (!Number.isFinite(minX)) return null;
  if (!wm) {
    const sx = Math.abs(object.scale?.x ?? 1);
    const sy = Math.abs(object.scale?.y ?? 1);
    const sz = Math.abs(object.scale?.z ?? 1);
    return [round((maxX - minX) * sx), round((maxY - minY) * sy), round((maxZ - minZ) * sz)];
  }
  // Transform 8 local box corners by pure-JS column-major world matrix `wm`.
  let wMinX = Infinity, wMinY = Infinity, wMinZ = Infinity;
  let wMaxX = -Infinity, wMaxY = -Infinity, wMaxZ = -Infinity;
  for (const cx of [minX, maxX]) {
    for (const cy of [minY, maxY]) {
      for (const cz of [minZ, maxZ]) {
        const wx = wm[0] * cx + wm[4] * cy + wm[8] * cz + wm[12];
        const wy = wm[1] * cx + wm[5] * cy + wm[9] * cz + wm[13];
        const wz = wm[2] * cx + wm[6] * cy + wm[10] * cz + wm[14];
        if (wx < wMinX) wMinX = wx; if (wx > wMaxX) wMaxX = wx;
        if (wy < wMinY) wMinY = wy; if (wy > wMaxY) wMaxY = wy;
        if (wz < wMinZ) wMinZ = wz; if (wz > wMaxZ) wMaxZ = wz;
      }
    }
  }
  return [round(wMaxX - wMinX), round(wMaxY - wMinY), round(wMaxZ - wMinZ)];
}

function mulMat4(a, b) {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col += 1) {
    const b0 = b[col * 4], b1 = b[col * 4 + 1], b2 = b[col * 4 + 2], b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function localMat4(obj) {
  if (obj.matrixAutoUpdate === false && obj.matrix?.elements) {
    return Float64Array.from(obj.matrix.elements);
  }
  const px = obj.position?.x ?? 0, py = obj.position?.y ?? 0, pz = obj.position?.z ?? 0;
  const sx = obj.scale?.x ?? 1, sy = obj.scale?.y ?? 1, sz = obj.scale?.z ?? 1;
  let qx = 0, qy = 0, qz = 0, qw = 1;
  if (obj.quaternion && Number.isFinite(obj.quaternion.w)) {
    qx = obj.quaternion.x ?? 0; qy = obj.quaternion.y ?? 0; qz = obj.quaternion.z ?? 0; qw = obj.quaternion.w;
  } else if (obj.rotation && (obj.rotation.x || obj.rotation.y || obj.rotation.z)) {
    const rx = (obj.rotation.x || 0) * 0.5, ry = (obj.rotation.y || 0) * 0.5, rz = (obj.rotation.z || 0) * 0.5;
    const c1 = Math.cos(rx), c2 = Math.cos(ry), c3 = Math.cos(rz);
    const s1 = Math.sin(rx), s2 = Math.sin(ry), s3 = Math.sin(rz);
    qx = s1 * c2 * c3 + c1 * s2 * s3;
    qy = c1 * s2 * c3 - s1 * c2 * s3;
    qz = c1 * c2 * s3 + s1 * s2 * c3;
    qw = c1 * c2 * c3 - s1 * s2 * s3;
  }
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2;
  const yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  return Float64Array.from([
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    px, py, pz, 1,
  ]);
}

function readAgentIdSafe(object, snapshotEntry, duplicateSet, regMap) {
  if (snapshotEntry) return snapshotEntry.agentId || null;
  const raw = typeof object?.userData?.agentId === 'string' ? object.userData.agentId.trim() : '';
  if (!raw) return null;
  if (duplicateSet?.has(raw) && regMap?.get(raw) !== object) return null;
  if (regMap && regMap.get(raw) !== object) return null;
  return raw;
}

/**
 * Builds a deterministic, read-only, selection-first scene digest with world transforms.
 * @param {object|null} scene
 * @param {object} [options]
 * @param {string[]} [options.selection]          Legacy display names (used only if selectedObjects omitted)
 * @param {object[]} [options.selectedObjects]    Live Object3D references for identity-based selection
 * @param {object|null} [options.activeObject]    Active Object3D reference
 * @param {object|null} [options.snapshot]        Optional extractSceneGraphSnapshot() output
 * @param {object|null} [options.idRegistry]      Optional IdRegistry (read-only lookup only)
 * @param {string[]} [options.spatialAlerts]      Optional concise spatial alert lines
 * @param {number} [options.maxObjects=24]
 * @param {number} [options.maxDepth=10000]
 */
export function buildSceneDigest(scene, options = {}) {
  const maxObjects = Number.isFinite(options.maxObjects) ? Math.max(1, options.maxObjects) : 24;
  const maxDepth = Number.isInteger(options.maxDepth) ? Math.max(0, options.maxDepth) : 10000;
  const snapshot = options.snapshot || null;
  const idRegistry = options.idRegistry || null;
  const regMap = idRegistry?.map instanceof Map ? idRegistry.map : idRegistry;

  const hasIdentitySel = Array.isArray(options.selectedObjects) || options.selectedObjects instanceof Set || Boolean(options.activeObject);
  const selectedObjSet = new Set();
  if (options.selectedObjects) {
    for (const o of options.selectedObjects) if (o) selectedObjSet.add(o);
  }
  if (options.activeObject) selectedObjSet.add(options.activeObject);
  const legacySelection = Array.isArray(options.selection) ? options.selection.filter(Boolean).map(String) : [];
  const legacySelSet = new Set(legacySelection);

  const counts = {
    objects: 0, meshes: 0, groups: 0, lights: 0, cameras: 0,
    skinned: 0, bones: 0, vertices: 0, triangles: 0,
  };
  const objects = [];
  const materials = new Set();
  const clips = new Set();
  const lights = [];
  const cameras = [];
  const referencePlanes = [];
  const selectedLabels = [];
  const selectedEntries = [];
  const semantics = { brep: false, rig: false, modifiers: false, shaderGraph: false, paintLayers: false, physics: false, unlit: false };
  const identityMat = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  let anonymous = 0;

  const labelFor = (object, kind) => {
    const name = String(object.name || '').trim();
    if (name) return name;
    anonymous += 1;
    return `${kind}#${anonymous}`;
  };

  // Iterative pre-order traversal (safe for depth >= 10,000 hierarchies).
  const visited = [];
  const seen = new Set();
  const tagCounts = new Map();
  if (scene) {
    const roots = Array.isArray(scene.children) ? scene.children : [];
    const stack = [];
    for (let i = roots.length - 1; i >= 0; i -= 1) {
      stack.push({ object: roots[i], parentMat: identityMat, depth: 1 });
    }
    while (stack.length > 0) {
      const { object, parentMat, depth } = stack.pop();
      if (!object || seen.has(object) || isHelper(object)) continue;
      if (object.userData?.isSystemObject) {
        if (/^scene_collection$/i.test(String(object.name || '')) && Array.isArray(object.children)) {
          for (let i = object.children.length - 1; i >= 0; i -= 1) {
            stack.push({ object: object.children[i], parentMat, depth });
          }
        }
        continue;
      }
      seen.add(object);
      const snapEntry = snapshot?.entryByNode?.get(object) || null;
      const wm = snapEntry?.worldMatrix || mulMat4(parentMat, localMat4(object));
      const rawTag = typeof object.userData?.agentId === 'string' ? object.userData.agentId.trim() : '';
      if (rawTag) tagCounts.set(rawTag, (tagCounts.get(rawTag) || 0) + 1);
      visited.push({ object, wm, snapEntry, depth });
      if (depth < maxDepth && Array.isArray(object.children)) {
        for (let i = object.children.length - 1; i >= 0; i -= 1) {
          stack.push({ object: object.children[i], parentMat: wm, depth: depth + 1 });
        }
      }
    }
  }

  const duplicateIds = new Set();
  for (const [id, cnt] of tagCounts.entries()) if (cnt > 1) duplicateIds.add(id);

  for (const { object, wm, snapEntry } of visited) {
    counts.objects += 1;
    if (object.isBone) { counts.bones += 1; semantics.rig = true; }
    if (object.isLight) counts.lights += 1;
    if (object.isCamera) counts.cameras += 1;
    if (object.isGroup || object.type === 'Group' || object.type === 'Scene') counts.groups += 1;
    if (typeof object.geometry?.userData?.occtBrep === 'string' && object.geometry.userData.occtBrep.length > 0) semantics.brep = true;
    if (Array.isArray(object.userData?.modifierStack) && object.userData.modifierStack.length > 0) semantics.modifiers = true;
    if ([object.material].flat().some((m) => m?.userData?.shaderGraphJson)) semantics.shaderGraph = true;
    if (object.userData?.paintStack) semantics.paintLayers = true;
    if (object.userData?.physics) semantics.physics = true;

    const agentId = readAgentIdSafe(object, snapEntry, duplicateIds, regMap);
    const wPos = snapEntry?.aabb
      ? [
          round((snapEntry.aabb.minX + snapEntry.aabb.maxX) * 0.5),
          round((snapEntry.aabb.minY + snapEntry.aabb.maxY) * 0.5),
          round((snapEntry.aabb.minZ + snapEntry.aabb.maxZ) * 0.5),
        ]
      : [round(wm[12]), round(wm[13]), round(wm[14])];

    if (object.isLight) {
      lights.push({ name: object.name || object.type || 'Light', type: object.type || 'Light', agentId, position: wPos });
    } else if (object.isCamera) {
      cameras.push({ name: object.name || object.type || 'Camera', type: object.type || 'Camera', agentId, position: wPos });
    }

    if (object.isMesh || object.isSkinnedMesh) {
      counts.meshes += 1;
      if (object.isSkinnedMesh) { counts.skinned += 1; semantics.rig = true; }
      const vertices = readVertices(object.geometry);
      const instanceCount = object.isInstancedMesh ? Math.max(0, Number(object.count) || 0) : 1;
      const triangles = readTriangles(object.geometry) * instanceCount;
      counts.vertices += vertices;
      counts.triangles += triangles;
      const matNames = materialNameList(object.material);
      for (const name of matNames) materials.add(name);
      const meshKind = object.isSkinnedMesh ? 'SkinnedMesh' : (object.isInstancedMesh ? 'InstancedMesh' : 'Mesh');
      const label = labelFor(object, meshKind);
      const selected = hasIdentitySel
        ? selectedObjSet.has(object)
        : (legacySelSet.has(label) || (agentId && legacySelSet.has(agentId)));
      const size = snapEntry?.aabb
        ? [
            round(snapEntry.aabb.maxX - snapEntry.aabb.minX),
            round(snapEntry.aabb.maxY - snapEntry.aabb.minY),
            round(snapEntry.aabb.maxZ - snapEntry.aabb.minZ),
          ]
        : readLocalSizeFromGeom(object, wm);
      const entry = {
        name: label, type: meshKind, agentId, vertices, triangles,
        material: matNames.join(' + '), position: wPos, size,
        skinned: Boolean(object.isSkinnedMesh),
        morphTargets: Array.isArray(object.morphTargetInfluences) ? object.morphTargetInfluences.length : 0,
        instanceCount, selected, isActive: Boolean(options.activeObject && object === options.activeObject),
        boundsMode: snapEntry?.boundsMode || null,
      };
      objects.push(entry);
      if (object.userData?.isImageObject) {
        referencePlanes.push({
          name: label,
          agentId,
          mode: String(object.userData.imageMode || 'reference'),
          align: String(object.userData.align || 'view'),
          baseWidth: round(object.userData.baseWidth || (size ? size[0] : 4)),
          aspect: round(object.userData.aspect || 1, 3),
        });
      }
      if (selected) { selectedLabels.push(label); selectedEntries.push({ name: label, agentId, type: meshKind }); }
    } else if (object.isGroup || object.type === 'Group') {
      const label = labelFor(object, 'Group');
      const selected = hasIdentitySel
        ? selectedObjSet.has(object)
        : (legacySelSet.has(label) || (agentId && legacySelSet.has(agentId)));
      const size = snapEntry?.aabb
        ? [
            round(snapEntry.aabb.maxX - snapEntry.aabb.minX),
            round(snapEntry.aabb.maxY - snapEntry.aabb.minY),
            round(snapEntry.aabb.maxZ - snapEntry.aabb.minZ),
          ]
        : null;
      const entry = {
        name: label, type: 'Group', agentId, vertices: 0, triangles: 0,
        material: '', position: wPos, size, skinned: false, morphTargets: 0,
        instanceCount: 1, selected, isActive: Boolean(options.activeObject && object === options.activeObject),
        boundsMode: snapEntry?.boundsMode || null,
      };
      objects.push(entry);
      if (selected) { selectedLabels.push(label); selectedEntries.push({ name: label, agentId, type: 'Group' }); }
    }

    const animations = object.animations || object.userData?.animations;
    if (Array.isArray(animations)) {
      for (const clip of animations) if (clip && clip.name) clips.add(String(clip.name));
    }
  }

  semantics.unlit = Boolean(
    counts.meshes > 0 && counts.lights === 0 && !(scene?.environment || scene?.userData?.rawEnvironmentSource),
  );

  // Selection-first ordering (active first, then selected, then largest triangles).
  objects.sort((a, b) => (
    (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0) ||
    (b.selected ? 1 : 0) - (a.selected ? 1 : 0) ||
    b.triangles - a.triangles ||
    b.vertices - a.vertices ||
    a.name.localeCompare(b.name)
  ));
  const truncated = objects.length > maxObjects;

  return {
    isEmpty: counts.objects === 0,
    counts: { ...counts, materials: materials.size, clips: clips.size },
    objects: objects.slice(0, maxObjects),
    lights: lights.slice(0, 8),
    cameras: cameras.slice(0, 6),
    referencePlanes: referencePlanes.slice(0, 8),
    semantics,
    spatialAlerts: Array.isArray(options.spatialAlerts) ? options.spatialAlerts.slice(0, 6) : [],
    materials: Array.from(materials).sort().slice(0, 24),
    clips: Array.from(clips).sort().slice(0, 16),
    selection: hasIdentitySel ? selectedLabels : legacySelection,
    selectedEntries,
    truncated,
  };
}

export function fitLinesToBudget(lines, maxChars) {
  const out = [];
  let used = 0;
  let dropped = false;
  for (const line of lines) {
    if (!line) continue;
    const cost = (out.length > 0 ? 1 : 0) + line.length;
    if (used + cost <= maxChars) {
      out.push(line);
      used += cost;
    } else {
      dropped = true;
      break;
    }
  }
  if (!dropped) return out.join('\n');
  if (out.length === 0) {
    return maxChars >= 2 ? `${lines[0].slice(0, maxChars - 1).trimEnd()}…` : '…'.slice(0, maxChars);
  }
  while (out.length > 0 && out.join('\n').length + 2 > maxChars) out.pop();
  if (out.length === 0) return `${lines[0].slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  return `${out.join('\n')}\n…`;
}

/**
 * Formats digest into complete, priority-ordered lines strictly within `maxChars`.
 */
function cleanDigestLabel(raw, maxLen = 80) {
  const s = String(raw || '').replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

export function formatSceneDigestForPrompt(digest, options = {}) {
  if (!digest) return 'Scene digest unavailable.';
  const maxChars = Number.isFinite(options.maxChars) ? Math.max(200, options.maxChars) : 1600;
  const extraCues = Array.isArray(options.extraCues) ? options.extraCues.filter(Boolean) : [];

  if (digest.isEmpty) {
    const base = ['The scene is EMPTY (no user objects). Build the requested asset from scratch.', ...extraCues];
    return fitLinesToBudget(base, maxChars);
  }

  const c = digest.counts;
  const lines = [];
  lines.push(
    `Scene: ${c.objects} objects (${c.meshes} meshes, ${c.groups} groups, ${c.lights} lights, ${c.cameras} cameras), ` +
    `${c.triangles} triangles / ${c.vertices} vertices, ${c.skinned} skinned, ${c.bones} bones.`,
  );
  if (digest.selection.length) lines.push(`Selection: ${digest.selection.map((s) => cleanDigestLabel(s)).join(', ')}`);

  // Include active/capability cues high in priority so they never get dropped.
  for (const cue of extraCues) lines.push(cue);
  const caps = [];
  if (digest.semantics?.brep) caps.push('brep');
  if (digest.semantics?.rig) caps.push('rig');
  if (digest.semantics?.modifiers) caps.push('modifiers');
  if (digest.semantics?.shaderGraph) caps.push('shader-graph');
  if (digest.semantics?.paintLayers) caps.push('paint-layers');
  if (digest.semantics?.physics) caps.push('physics');
  if (caps.length) lines.push(`Scene capabilities: ${caps.join(', ')}`);
  if (digest.semantics?.unlit) lines.push('Lighting: unlit (0 lights, no environment)');
  if (Array.isArray(digest.referencePlanes) && digest.referencePlanes.length) {
    const refSummary = digest.referencePlanes
      .map((r) => `${cleanDigestLabel(r.name)}(${cleanDigestLabel(r.mode, 24)}, align:${cleanDigestLabel(r.align, 16)}, w:${r.baseWidth}m${r.agentId ? `, id:${cleanDigestLabel(r.agentId, 32)}` : ''})`)
      .join('; ');
    lines.push(`Reference planes: ${refSummary}`);
  }
  if (Array.isArray(digest.spatialAlerts) && digest.spatialAlerts.length) {
    lines.push(`Spatial alerts: ${digest.spatialAlerts.join('; ')}`);
  }

  if (digest.objects.length) {
    lines.push('Objects (selected & largest first):');
    for (const object of digest.objects) {
      const id = object.agentId ? `, id:${cleanDigestLabel(object.agentId, 32)}` : '';
      const sel = object.selected ? ', SELECTED' : '';
      const inst = object.instanceCount > 1 ? `, x${object.instanceCount}` : '';
      const mat = object.material ? `, mat: ${cleanDigestLabel(object.material)}` : '';
      const morph = object.morphTargets ? `, ${object.morphTargets} morphs` : '';
      const tris = object.type === 'Group' ? '' : `, ${object.triangles} tris`;
      const pos = Array.isArray(object.position) ? `, pos:[${object.position.join(',')}]` : '';
      const sz = Array.isArray(object.size) ? `, size:[${object.size.join(',')}]` : '';
      lines.push(`- ${cleanDigestLabel(object.name)} [${object.type}${id}${sel}${tris}${inst}${pos}${sz}${mat}${morph}]`);
    }
  }

  if (digest.truncated) lines.push(`(${Math.max(0, c.objects - digest.objects.length)} smaller objects omitted)`);
  if (digest.materials.length) lines.push(`Materials: ${digest.materials.map((m) => cleanDigestLabel(m)).join(', ')}`);
  if (digest.clips.length) lines.push(`Animation clips: ${digest.clips.map((cl) => cleanDigestLabel(cl)).join(', ')}`);
  lines.push('Build ON these objects. Do not recreate what already exists unless the user asks.');

  return fitLinesToBudget(lines, maxChars);
}

/**
 * Removes `<think>...</think>` blocks (including unclosed trailing tags) before parsing code/JSON.
 */
export function stripThinkingTags(rawText) {
  return String(rawText || '')
    .replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, '')
    .trim();
}

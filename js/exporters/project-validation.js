import { forEachMaterialTexture } from '../core/data-blocks.js';
import { variantMaterials } from '../core/material-variants.js';
import { originalLabel } from '../core/gltf-extras.js';
import { copyCameraFrame } from '../core/camera-frame.js';
import { CylinderGeometry } from 'three';

const record = value => value && typeof value === 'object' && !Array.isArray(value);
const named = item => record(item) && (item.name == null || typeof item.name === 'string');
const table = (value, valid) => record(value) && Object.entries(value).every(([key, entry]) => valid(entry, key));
const vector = (value, size) => Array.isArray(value) && value.length === size && value.every(Number.isFinite);

// Older WBS packages sometimes retained only nonzero normal components.
// An unchanged cylinder has an exact analytic source, including smooth UV
// seams. Never trust primitive metadata alone after modeling edits.
function originalNormals(g, spec) {
  if (spec?.type !== 'CylinderGeometry' || !spec.parameters) return null;
  const p = spec.parameters;
  const n = p.radialSegments, h = p.heightSegments;
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(h) || n < 3 || h < 1 ||
      (n + 1) * (h + 1) > g.attributes.position.count || !g.index) return null;
  const ref = CylinderGeometry.fromJSON(p);
  const same = (a,b) => a.length === b.length && a.every((v,i)=>v === b[i]);
  const normal = ref.attributes.normal;
  const match = same(ref.attributes.position.array,g.attributes.position.array) &&
    same(ref.index.array,g.index.array) &&
    same(normal.array.filter(x=>x!==0),g.attributes.normal.array);
  ref.dispose();
  return match ? normal : null;
}

export function repairProjectNormals(root, objects = []) {
  let specs;
  root.traverse(node => {
    if (!node.isMesh) return;
    const g = node.geometry;
    const { normal, position } = g.attributes;
    if (!normal || !position || normal.count === position.count) return;
    if (position.itemSize !== 3 || !Number.isInteger(position.count) ||
        (g.index && g.index.array.some(i=>i >= position.count))) {
      throw new Error('Invalid geometry for normal recovery.');
    }
    specs ??= new Map(objects.map(o=>[o.uuid,o.geometry]));
    const recovered = originalNormals(g,specs.get(node.uuid));
    if (recovered) g.setAttribute('normal',recovered);
    else {
      g.deleteAttribute('normal');
      g.computeVertexNormals();
      console.warn('[WBS] Recalculated incomplete mesh normals',node.uuid);
    }
  });
}

// Keep Three's compatibility fields for older readers. Material.toJSON uses
// packed sRGB (lossy even for colours in [0,1]) and texture TRS cannot express
// every glTF texture matrix. Both corrections belong to the shared resource.
const linearSlots = ['color', 'emissive', 'specular', 'specularColor', 'sheenColor', 'attenuationColor', 'blendColor'];
export function projectSceneState(root, graph, sourceVersion) {
  const reading = sourceVersion !== undefined;
  // Imported glTF document groups are containers, not authored nodes.
  // Private userData is stripped before saving. Keep only explicit IDs in
  // the project graph so a coincidentally named user group is never flattened.
  const ids = graph.studioGltfDocuments ?? [];
  if (!Array.isArray(ids)) throw new Error('Invalid glTF document references.');
  const documents = new Set(ids);
  if (documents.size !== ids.length) throw new Error('Duplicate glTF document reference.');
  const aimIds = graph.studioLightAims ?? [];
  if (!Array.isArray(aimIds)) throw new Error('Invalid glTF light targets.');
  const aims = new Set(aimIds);
  if (aims.size !== aimIds.length) throw new Error('Duplicate glTF light target.');
  // Light.toJSON also packs linear RGB into sRGB8. Match the actual saved
  // nodes by UUID so excluded system lights never enter the project.
  const nodes = new Map();
  function collectNodes(def) {
    nodes.set(def.uuid, def);
    for (const child of def.children || []) collectNodes(child);
  }
  if (graph.object) collectNodes(graph.object);
  let packedPhysical = false, packedLight = false;
  const materials = new Map((graph.materials || []).map(m => [m.uuid, m]));
  const textures = new Map((graph.textures || []).map(t => [t.uuid, t]));
  const seen = new Set();
  root.traverse(node => {
    if (reading) {
      delete node.userData._gltfDocument;
      delete node.userData._gltfLightAim;
      if (node.parent?.target === node && (node.parent.isDirectionalLight || node.parent.isSpotLight) &&
          node.type === 'Object3D' && aims.delete(node.uuid)) node.userData._gltfLightAim = true;
      if (node !== root && node.isGroup && documents.delete(node.uuid)) node.userData._gltfDocument = true;
    } else if (node.userData._gltfLightAim && node.parent?.target === node) {
      (graph.studioLightAims ??= []).push(node.uuid);
    } else if (node !== root && node.isGroup && node.userData._gltfDocument === true) {
      (graph.studioGltfDocuments ??= []).push(node.uuid);
    }
    const def = nodes.get(node.uuid);
    if (reading) {
      delete node.userData._gltfLabel;
      if (def?.studioNodeLabel !== undefined) {
        if (typeof def.studioNodeLabel !== 'string') throw new Error('Invalid glTF node label.');
        node.userData._gltfLabel = { name:def.studioNodeLabel, binding:node.name };
      }
    } else if (def && originalLabel(node) !== undefined) def.studioNodeLabel = originalLabel(node);
    if (node.isCamera && def) {
      if (reading) {
        delete node.userData._gltfCameraName;
        delete node.userData._gltfAutoAspect;
        if (node.isPerspectiveCamera && def.studioAutoAspect === true) node.userData._gltfAutoAspect = true;
        if (def.studioCameraName !== undefined) {
          if (typeof def.studioCameraName !== 'string') throw new Error('Invalid camera definition name.');
          node.userData._gltfCameraName = def.studioCameraName;
        }
      } else {
        copyCameraFrame(node,def);
        if (node.userData._gltfAutoAspect === true) def.studioAutoAspect = true;
        if (typeof node.userData._gltfCameraName === 'string') def.studioCameraName = node.userData._gltfCameraName;
      }
    }
    if (node.isLight && def) {
      if (reading) {
        delete node.userData._gltfLightName;
        if (def.studioLightName !== undefined) {
          if (typeof def.studioLightName !== 'string') throw new Error('Invalid light definition name.');
          node.userData._gltfLightName = def.studioLightName;
        }
      } else {
        if (typeof node.userData._gltfLightName === 'string') def.studioLightName = node.userData._gltfLightName;
        def.studioLinearColors = { color:node.color.toArray() };
        if (node.groundColor?.isColor) def.studioLinearColors.groundColor = node.groundColor.toArray();
      }
      const colors = def.studioLinearColors;
      // Older files only contain the quantized Three compatibility fields.
      if (colors === undefined) {
        if (sourceVersion >= 7) throw new Error('Missing linear light color.');
        packedLight = true;
      } else {
        if (!table(colors, (rgb,k) => (k === 'color' || k === 'groundColor') && node[k]?.isColor && vector(rgb,3)) ||
            !colors.color || (node.groundColor?.isColor && !colors.groundColor)) throw new Error('Invalid linear light color.');
        if (reading) for (const [k,rgb] of Object.entries(colors)) node[k].fromArray(rgb);
      }
    }
    if (!node.material) return;
    for (const material of [node.material, variantMaterials(node)].flat()) {
      if (!material || seen.has(material)) continue;
      seen.add(material);
      const m = materials.get(material.uuid);
      if (m) {
        if (!reading) {
          const colors = {};
          for (const slot of linearSlots) {
            if (material[slot]?.isColor) colors[slot] = material[slot].toArray();
          }
          if (Object.keys(colors).length) m.studioLinearColors = colors;
        }
        if (reading && linearSlots.some(k => typeof m[k] === 'number' && material[k]?.isColor &&
          m.studioLinearColors?.[k] === undefined)) {
          if (sourceVersion >= 6) throw new Error('Missing linear material color.');
          if (material.isMeshPhysicalMaterial) packedPhysical = true;
        }
        if (m.studioLinearColors !== undefined) {
          if (!table(m.studioLinearColors, (rgb, k) =>
            linearSlots.includes(k) && material[k]?.isColor && vector(rgb, 3))) {
            throw new Error('Invalid linear material color.');
          }
          if (reading) for (const [k, rgb] of Object.entries(m.studioLinearColors)) material[k].fromArray(rgb);
        }
      }
      if (!textures.size) continue;
      forEachMaterialTexture(material, texture => {
        const def = textures.get(texture.uuid);
        if (!def) return;
        if (reading && def.studioUvMatrix != null) {
          if (!vector(def.studioUvMatrix, 9)) throw new Error('Invalid project UV transform.');
          texture.matrix.fromArray(def.studioUvMatrix);
          texture.matrixAutoUpdate = false;
        } else if (!reading && texture.matrixAutoUpdate === false) {
          def.studioUvMatrix = texture.matrix.toArray();
        }
      });
    }
  });
  if (documents.size) throw new Error('Missing glTF document group.');
  if (aims.size) throw new Error('Missing glTF light target.');
  return { packedPhysical, packedLight };
}

// The authoritative scatter array holds one 4×4 transform per instance.
// Validate the payload length even when the saved LOD buckets are empty.
function scatterCount(group) {
  const field = group?.matrices;
  if (Array.isArray(field) || field instanceof Float32Array) {
    return field.length % 16 === 0 && field.every(Number.isFinite) ? field.length / 16 : -1;
  }
  if (!field?.__f32 || typeof field.data !== 'string' || field.data.length % 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(field.data)) return -1;
  const padding = field.data.endsWith('==') ? 2 : field.data.endsWith('=') ? 1 : 0;
  const bytes = field.data.length / 4 * 3 - padding;
  if (bytes % 64 || (field.count != null && field.count !== bytes / 4)) return -1;
  return bytes / 64;
}

export function validateSceneInventory(root, objects, scatterGroups) {
  const ids = new Map();
  const visit = node => {
    if (!named(node) || typeof node.uuid !== 'string' || !node.uuid || ids.has(node.uuid) ||
        (node.userData != null && !record(node.userData)) ||
        (node.matrix != null && !vector(node.matrix, 16)) ||
        (node.position !== undefined && !vector(node.position, 3)) ||
        (node.scale !== undefined && !vector(node.scale, 3)) ||
        (node.quaternion !== undefined && !vector(node.quaternion, 4)) ||
        (node.children != null && !Array.isArray(node.children))) throw new Error('Invalid scene node.');
    if (node.userData?.isScatterGroup) {
      const count = scatterCount(scatterGroups?.[node.uuid]);
      if (count < 0 || (node.userData.instanceCount != null && count !== node.userData.instanceCount)) {
        throw new Error('Missing or incomplete scatter matrices.');
      }
    }
    ids.set(node.uuid, node);
    node.children?.forEach(visit);
  };
  visit(root);
  // A legacy header has dimensions and names, but cannot recover a missing
  // mesh, skin or its instance matrices. Stop before replacing the live scene.
  for (const item of objects || []) {
    // Older headers also listed paint/sculpt cursors outside the project.
    if (!item.uuid || !['Mesh','Points'].includes(item.type) || item.userData?.isSystemHelper === true) continue;
    const node = ids.get(item.uuid);
    if (!node?.geometry || (item.type === 'Points') !== (node.type === 'Points') ||
        (item.instanceCount != null &&
        (node.type !== 'InstancedMesh' || node.count !== item.instanceCount ||
         !(node.instanceMatrix?.array?.length >= node.count * 16)))) {
      throw new Error(`Incomplete scene graph for "${item.name || item.uuid}". Check the original model or another project backup.`);
    }
  }
}

export function validateProject(data) {
  if (data.objects !== undefined && (!Array.isArray(data.objects) || !data.objects.every(item =>
    named(item) && ['position', 'rotation', 'scale'].every(k => item[k] == null || vector(item[k], 3))))) {
    throw new Error('Invalid project object or transform.');
  }
  if (data.sceneGraph) validateSceneInventory(data.sceneGraph.object, data.objects, data.scatterGroups);
  if (data.dataBlocks != null && !table(data.dataBlocks, (entries, key) =>
    key === 'version' ? Number.isInteger(entries) : table(entries, entry =>
    record(entry) && (entry.users == null || Array.isArray(entry.users))))) throw new Error('Invalid data blocks.');
  if (data.paintStacks != null && !table(data.paintStacks, stack => table(stack, slot =>
    record(slot) && Array.isArray(slot.layers) && slot.layers.every(record)))) throw new Error('Invalid paint layers.');

  if (data.scatterGroups != null && !table(data.scatterGroups, group => scatterCount(group) >= 0)) {
    throw new Error('Invalid instance matrices.');
  }

  const tree = data.collectionsData;
  if (tree == null) return;
  const valid = (list, fields) => Array.isArray(list) && list.every(entry =>
    named(entry) && typeof entry.id === 'string' && entry.id &&
    fields.every(field => entry[field] == null ||
      (Array.isArray(entry[field]) && entry[field].every(id => typeof id === 'string'))));
  if (!valid(tree.collections, ['childIds', 'objectUuids']) ||
      !valid(tree.viewLayers ?? [], ['excludedCollectionIds', 'holdoutCollectionIds'])) {
    throw new Error('Invalid project collections or view layers.');
  }
  const byId = new Map(tree.collections.map(c => [c.id, c]));
  if (byId.size !== tree.collections.length) throw new Error('Duplicate collection.');
  for (const c of tree.collections) {
    const path = new Set();
    for (let node = c; node; node = byId.get(node.parentId)) {
      if (path.has(node.id) || (node.parentId != null && !byId.has(node.parentId))) {
        throw new Error('Invalid collection parent.');
      }
      path.add(node.id);
    }
    if (c.childIds?.some(id => byId.get(id)?.parentId !== c.id)) throw new Error('Invalid collection child.');
  }
}

// Only for newly decoded, unpublished nodes. Shared textures are released once.
export function disposePrepared(nodes) {
  const resources = new Set();
  for (const root of nodes) root.traverse(node => {
    if (node.geometry) resources.add(node.geometry);
    for (const m of [node.material, node.userData?.__importedMaterial, variantMaterials(node)].flat()) {
      if (!m) continue;
      resources.add(m);
      forEachMaterialTexture(m, texture => resources.add(texture));
    }
  });
  for (const resource of resources) resource.dispose?.();
}

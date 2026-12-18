import { editableMaterial, setEditableMaterial } from '../core/editable-material.js';
import { materialHistoryResources, visitTypedHistoryBuffer } from '../core/history-resource-budget.js';
import { applyTriplanarUV } from '../core/geometry/parametric-cad.js';
import { textureLeaseRegistry } from '../render/texture-lease-registry.js';

// Capture the editable binding, never the shared viewport preview. Recheck
// the whole selection before allocating derivatives or changing any mesh.
export function capturePbrTargets(roots, slot, sm, scene) {
  const epoch = sm?._sceneEpoch;
  const targets = new Map();
  for (const root of roots) {
    root.traverse(mesh => {
      if ((!mesh.isMesh && !mesh.isInstancedMesh) || targets.has(mesh)) return;
      const material = editableMaterial(mesh);
      const slots = Array.isArray(material) ? material.slice() : [material];
      if (slot !== null && slot >= slots.length) return;
      targets.set(mesh, { material, slots, geometry: mesh.geometry, parent: mesh.parent,
        attached: sm?._isAttachedToScene?.(mesh) });
    });
  }
  function assertActive(currentScene, signal) {
    for (const [mesh, before] of targets) {
      if (scene !== currentScene || sm?._sceneEpoch !== epoch ||
          (before.attached && !sm._isAttachedToScene(mesh)) || signal?.aborted) {
        throw Object.assign(new Error('PBR target is no longer active.'), { code: 'E_CANCELLED' });
      }
      const current = editableMaterial(mesh);
      if (mesh.parent !== before.parent || mesh.geometry !== before.geometry || current !== before.material ||
          (Array.isArray(current) && (current.length !== before.slots.length ||
            current.some((m, i) => m !== before.slots[i])))) {
        throw Object.assign(new Error('PBR target changed during generation.'), { code: 'E_TX_CONFLICT' });
      }
    }
  }
  return { targets, assertActive };
}

// Generate missing attributes off-scene, once per geometry. This also isolates
// computeVertexNormals() when the source has neither UVs nor normals.
function stageAttributes(records, uvMeters, THREE) {
  const changes = new Map();
  for (const { mesh } of records) {
    const geometry = mesh.geometry;
    const attrs = geometry?.attributes;
    if (!attrs?.position || attrs.uv || changes.has(geometry)) continue;
    const scratch = new THREE.BufferGeometry();
    scratch.setAttribute('position', attrs.position);
    if (attrs.normal) scratch.setAttribute('normal', attrs.normal);
    scratch.setIndex(geometry.index);
    applyTriplanarUV(scratch, { metersPerTile: uvMeters }, THREE);
    const generated = [['uv', scratch.attributes.uv]];
    if (!attrs.normal) generated.push(['normal', scratch.attributes.normal]);
    changes.set(geometry, generated);
  }
  return changes;
}

export function commitPbrEdit({ records, uvMeters, THREE, scene, sm, eng, pattern, recordHistory }) {
  const attributes = stageAttributes(records, uvMeters, THREE);
  const swap = forward => {
    for (const [geometry, generated] of attributes) {
      for (const [key, value] of generated) {
        const current = geometry.attributes[key];
        if (forward && !current) geometry.setAttribute(key, value);
        if (!forward && current === value) geometry.deleteAttribute(key);
      }
    }
    for (const { mesh, prevMaterial, nextMaterial } of records) {
      setEditableMaterial(mesh, forward ? nextMaterial : prevMaterial);
    }
  };
  const notify = forward => {
    eng?.markShadowDirty?.();
    eng?.requestRender?.();
    sm?.emit?.('sceneChanged', { source: forward ? 'applyProceduralPBR' : 'applyProceduralPBR:undo',
      pattern, updatedMeshes: records.length });
  };
  const replay = forward => { swap(forward); notify(forward); };
  const before = records.map(r => r.prevMaterial);
  try {
    swap(true);
    if (recordHistory !== false && sm?.recordExecutedCommand) {
      const resources = materialHistoryResources(sm, before, records.map(r => r.nextMaterial));
      sm.recordExecutedCommand({
        description: `Apply Procedural PBR (${pattern})`, objects: records.map(r => r.mesh),
        ...resources,
        visitRetainedResources(visit) {
          resources.visitRetainedResources(visit);
          for (const generated of attributes.values()) {
            for (const [, attr] of generated) visitTypedHistoryBuffer(attr.array, visit);
          }
        },
        execute: () => replay(true), undo: () => replay(false),
      });
      if (sm._batchStack?.length) sm.markEdited();
    } else {
      const unused = new Set(before.flat());
      scene?.traverse(node => {
        const material = editableMaterial(node);
        if (Array.isArray(material)) material.forEach(m => unused.delete(m));
        else unused.delete(material);
      });
      for (const m of unused) if (m && !sm?._isMaterialLive?.(m)) textureLeaseRegistry.release(m);
      sm?.markEdited?.();
    }
  } catch (error) {
    swap(false);
    throw error;
  }
  return () => notify(true);
}

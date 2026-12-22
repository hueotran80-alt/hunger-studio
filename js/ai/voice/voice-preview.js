/**
 * Track 4.8B Isolated Visual Preview Manager (Decision 3B + P0 Section 7).
 *
 * Guarantees 100% isolation from production scene data:
 *  - NEVER calls SceneManager.addObject/removeObject, NEVER touches undoStack/redoStack,
 *    NEVER assigns agentId, NEVER mutates source geometries/materials/transforms,
 *    NEVER runs OCCT Worker or real mutations to fake previews.
 *  - Tags preview root and every descendant with `{ isHelper: true, isSystemObject: true,
 *    isInternal: true, excludeFromAgent: true, hideInOutliner: true, selectable: false,
 *    isVoicePreview: true }` so SceneManager, Outliner, Raycast, SceneIntelligence,
 *    AgentAPI, TxManager, GLB/WBS/Cloud Export, and Autosave completely ignore it.
 *  - Tracks and disposes ONLY exclusively owned geometries & materials.
 */
import * as THREE from 'three';
import { parseStepAgentIdRef } from './voice-action-specs.js';

const PREVIEW_ROOT_NAME = '__WBS_VOICE_PREVIEW_ROOT__';

function tagPreviewNode(node) {
  node.userData = {
    isHelper: true,
    isSystemObject: true,
    isInternal: true,
    excludeFromAgent: true,
    hideInOutliner: true,
    selectable: false,
    isVoicePreview: true,
  };
  node.raycast = () => {}; // Extra defense-in-depth against any raw THREE.Raycaster
  return node;
}

function buildPrimitiveGeometry(kind = 'cube', dims = {}) {
  const s = Number(dims.size) || 1;
  const w = Number(dims.width) || s;
  const h = Number(dims.height) || s;
  const d = Number(dims.depth) || s;
  const r = Number(dims.radius) || s * 0.5;
  switch (String(kind || 'cube').toLowerCase()) {
    case 'sphere': return new THREE.SphereGeometry(r, 20, 14);
    case 'cylinder': return new THREE.CylinderGeometry(Number(dims.radiusTop) || r, Number(dims.radiusBottom) || r, h, 20);
    case 'cone': return new THREE.ConeGeometry(r, h, 20);
    case 'plane': return new THREE.PlaneGeometry(w, d);
    case 'torus': return new THREE.TorusGeometry(Number(dims.majorRadius) || r, Number(dims.minorRadius) || Number(dims.tube) || r * 0.3, 12, 24);
    case 'box':
    case 'cube':
    default: return new THREE.BoxGeometry(w, h, d);
  }
}

function findObjectByAgentId(sceneManager, agent, agentId) {
  if (!agentId) return null;
  const lookup = agent?._identityLookup?.get?.(agentId);
  if (lookup?.parent) return lookup;
  for (const obj of (sceneManager?.objects?.values?.() || [])) {
    if (obj?.userData?.agentId === agentId) return obj;
  }
  return null;
}

function worldBoundsOf(obj) {
  const box = new THREE.Box3();
  if (!obj) return box;
  obj.updateMatrixWorld?.(true);
  box.setFromObject(obj);
  return box;
}

export class VoicePreviewManager {
  constructor() {
    this._root = null;
    this._scene = null;
    this._engine = null;
    this._ownedGeometries = new Set();
    this._ownedMaterials = new Set();
    this._summary = null;
    this._stats = { renderCount: 0, clearCount: 0, allocatedGeos: 0, disposedGeos: 0, allocatedMats: 0, disposedMats: 0 };
  }

  get isVisible() { return Boolean(this._root && this._root.parent); }
  get summary() { return this._summary ? { ...this._summary } : null; }
  get stats() { return { ...this._stats, liveOwnedGeos: this._ownedGeometries.size, liveOwnedMats: this._ownedMaterials.size }; }

  _ownGeo(geo) {
    this._ownedGeometries.add(geo);
    this._stats.allocatedGeos += 1;
    return geo;
  }

  _ownMat(mat) {
    this._ownedMaterials.add(mat);
    this._stats.allocatedMats += 1;
    return mat;
  }

  _addBoxHighlight(root, box, hexColor = 0xef4444, fillOpacity = 0.14) {
    if (!box || box.isEmpty()) return false;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const pad = 0.03;
    const geo = this._ownGeo(new THREE.BoxGeometry(
      Math.max(0.05, size.x + pad),
      Math.max(0.05, size.y + pad),
      Math.max(0.05, size.z + pad),
    ));
    const fillMat = this._ownMat(new THREE.MeshBasicMaterial({
      color: hexColor, transparent: true, opacity: fillOpacity, depthWrite: false, side: THREE.DoubleSide,
    }));
    const fill = tagPreviewNode(new THREE.Mesh(geo, fillMat));
    fill.position.copy(center);
    fill.renderOrder = 990;
    const edgeGeo = this._ownGeo(new THREE.EdgesGeometry(geo));
    const edgeMat = this._ownMat(new THREE.LineBasicMaterial({ color: hexColor, transparent: true, opacity: 0.95 }));
    const wire = tagPreviewNode(new THREE.LineSegments(edgeGeo, edgeMat));
    wire.position.copy(center);
    wire.renderOrder = 991;
    root.add(fill, wire);
    return true;
  }

  _addGhostMesh(root, { kind = 'cube', dims = {}, pos = [0, 0, 0], rot = [0, 0, 0], scale = [1, 1, 1], color = '#38bdf8', opacity = 0.45 }) {
    const geo = this._ownGeo(buildPrimitiveGeometry(kind, dims));
    const hex = typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? parseInt(color.slice(1), 16) : 0x38bdf8;
    const mat = this._ownMat(new THREE.MeshBasicMaterial({
      color: hex, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide,
    }));
    const mesh = tagPreviewNode(new THREE.Mesh(geo, mat));
    mesh.position.set(pos[0] || 0, pos[1] || 0, pos[2] || 0);
    mesh.rotation.set(rot[0] || 0, rot[1] || 0, rot[2] || 0);
    mesh.scale.set(scale[0] || 1, scale[1] || 1, scale[2] || 1);
    mesh.renderOrder = 990;

    const edgeGeo = this._ownGeo(new THREE.EdgesGeometry(geo));
    const edgeMat = this._ownMat(new THREE.LineBasicMaterial({ color: hex, transparent: true, opacity: 0.95 }));
    const wire = tagPreviewNode(new THREE.LineSegments(edgeGeo, edgeMat));
    wire.position.copy(mesh.position);
    wire.rotation.copy(mesh.rotation);
    wire.scale.copy(mesh.scale);
    wire.renderOrder = 991;

    root.add(mesh, wire);
    return { mesh, wire, mat, edgeMat, kind, dims };
  }

  renderPlanPreview(plan, { sceneManager = null, engine = null, agent = null } = {}) {
    this.clear();
    const scene = sceneManager?.scene || engine?.scene || null;
    if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) return null;

    const root = tagPreviewNode(new THREE.Group());
    root.name = PREVIEW_ROOT_NAME;

    const virtualGhosts = new Map(); // stepIndex -> ghost entry
    const items = [];
    let swatchColor = null;
    let affectedCount = 0;
    const precisions = new Set();

    for (const step of plan.steps) {
      const { toolId, canonicalArgs = [], stepIndex } = step;
      if (toolId === 'object.create' || toolId === 'cad.primitive') {
        const spec = canonicalArgs[0] || {};
        const kind = toolId === 'cad.primitive' ? (spec.primitive || spec.kind || 'box') : (spec.type || 'cube');
        if (kind === 'group' || spec.visible === false) {
          precisions.add('summary_only');
          items.push({ stepIndex, toolId, precision: 'summary_only', label: step.summary });
          continue;
        }
        const dims = toolId === 'cad.primitive'
          ? { width: spec.width, height: spec.height, depth: spec.depth, radius: spec.radius, radiusTop: spec.radiusTop, radiusBottom: spec.radiusBottom, majorRadius: spec.majorRadius, minorRadius: spec.minorRadius }
          : (spec.dimensions || {});
        const color = spec.color || '#38bdf8';
        if (spec.color) swatchColor = spec.color;
        const g = this._addGhostMesh(root, {
          kind,
          dims,
          pos: spec.position || [0, 0, 0],
          rot: spec.rotation || [0, 0, 0],
          scale: spec.scale || [1, 1, 1],
          color,
        });
        virtualGhosts.set(stepIndex, g);
        const precision = toolId === 'object.create' && ['box', 'cube'].includes(kind) && !spec.parentId ? 'exact_ghost' : 'approx_ghost';
        precisions.add(precision);
        affectedCount += 1;
        items.push({ stepIndex, toolId, precision, label: step.summary });
        continue;
      }

      if (toolId === 'object.transform') {
        const refIdx = parseStepAgentIdRef(canonicalArgs[0]);
        const patch = canonicalArgs[1] || {};
        if (refIdx && virtualGhosts.has(refIdx)) {
          const g = virtualGhosts.get(refIdx);
          if (patch.position) {
            if (patch.relative) g.mesh.position.set(g.mesh.position.x + patch.position[0], g.mesh.position.y + patch.position[1], g.mesh.position.z + patch.position[2]);
            else g.mesh.position.set(patch.position[0], patch.position[1], patch.position[2]);
            g.wire.position.copy(g.mesh.position);
          }
          if (patch.rotation) {
            if (patch.relative) g.mesh.rotation.set(g.mesh.rotation.x + patch.rotation[0], g.mesh.rotation.y + patch.rotation[1], g.mesh.rotation.z + patch.rotation[2]);
            else g.mesh.rotation.set(patch.rotation[0], patch.rotation[1], patch.rotation[2]);
            g.wire.rotation.copy(g.mesh.rotation);
          }
          if (patch.scale) {
            if (patch.relative) g.mesh.scale.set(g.mesh.scale.x * patch.scale[0], g.mesh.scale.y * patch.scale[1], g.mesh.scale.z * patch.scale[2]);
            else g.mesh.scale.set(patch.scale[0], patch.scale[1], patch.scale[2]);
            g.wire.scale.copy(g.mesh.scale);
          }
          precisions.add('exact_ghost');
          items.push({ stepIndex, toolId, precision: 'exact_ghost', label: step.summary });
          continue;
        }
        const target = findObjectByAgentId(sceneManager, agent, canonicalArgs[0]);
        if (target) {
          const curBox = worldBoundsOf(target);
          const size = curBox.isEmpty() ? new THREE.Vector3(1, 1, 1) : curBox.getSize(new THREE.Vector3());
          const center = curBox.isEmpty() ? target.position.clone() : curBox.getCenter(new THREE.Vector3());
          const nextPos = patch.position
            ? (patch.relative ? [center.x + patch.position[0], center.y + patch.position[1], center.z + patch.position[2]] : [patch.position[0], patch.position[1], patch.position[2]])
            : [center.x, center.y, center.z];
          const nextScale = patch.scale
            ? (patch.relative ? [patch.scale[0], patch.scale[1], patch.scale[2]] : [patch.scale[0] / (target.scale.x || 1), patch.scale[1] / (target.scale.y || 1), patch.scale[2] / (target.scale.z || 1)])
            : [1, 1, 1];
          this._addGhostMesh(root, {
            kind: 'box',
            dims: { width: Math.max(0.1, size.x), height: Math.max(0.1, size.y), depth: Math.max(0.1, size.z) },
            pos: nextPos,
            rot: patch.rotation || [target.rotation.x, target.rotation.y, target.rotation.z],
            scale: nextScale,
            color: '#22d3ee',
            opacity: 0.32,
          });
          precisions.add('approx_ghost');
          affectedCount += 1;
          items.push({ stepIndex, toolId, precision: 'approx_ghost', label: step.summary });
          continue;
        }
      }

      if (toolId === 'material.set' || toolId === 'material.applySpec') {
        const refIdx = parseStepAgentIdRef(canonicalArgs[0]);
        const patch = canonicalArgs[1] || {};
        const hexStr = patch.baseColor || patch.emissive || null;
        if (hexStr) swatchColor = hexStr;
        const hexVal = hexStr && /^#[0-9a-fA-F]{6}$/.test(hexStr) ? parseInt(hexStr.slice(1), 16) : 0xf59e0b;
        if (refIdx && virtualGhosts.has(refIdx)) {
          const g = virtualGhosts.get(refIdx);
          g.mat.color.setHex(hexVal);
          g.edgeMat.color.setHex(hexVal);
          precisions.add('approx_ghost');
          items.push({ stepIndex, toolId, precision: 'approx_ghost', swatchColor: hexStr, label: step.summary });
          continue;
        }
        const target = findObjectByAgentId(sceneManager, agent, canonicalArgs[0]);
        if (target && this._addBoxHighlight(root, worldBoundsOf(target), hexVal, 0.28)) {
          precisions.add('approx_ghost');
          affectedCount += 1;
          items.push({ stepIndex, toolId, precision: 'approx_ghost', swatchColor: hexStr, label: step.summary });
          continue;
        }
      }

      if (toolId === 'scene.delete') {
        const target = findObjectByAgentId(sceneManager, agent, canonicalArgs[0]);
        if (target && this._addBoxHighlight(root, worldBoundsOf(target), 0xef4444, 0.24)) {
          precisions.add('exact_highlight');
          affectedCount += 1;
          items.push({ stepIndex, toolId, precision: 'exact_highlight', label: step.summary });
          continue;
        }
      }

      if (toolId === 'scene.clear') {
        const objs = [...(sceneManager?.objects?.values?.() || [])].filter((o) => o?.parent && !o.userData?.isHelper && !o.userData?.isSystemObject);
        let boxed = 0;
        for (const o of objs.slice(0, 40)) {
          if (this._addBoxHighlight(root, worldBoundsOf(o), 0xef4444, 0.16)) boxed += 1;
        }
        affectedCount += objs.length;
        const precision = boxed > 0 ? 'summary_highlight' : 'summary_only';
        precisions.add(precision);
        items.push({ stepIndex, toolId, precision, affectedCount: objs.length, label: step.summary });
        continue;
      }

      // Complex ops (cad.boolean, modifier.*, lookdev.apply, camera.frame, scene.rename, voice.undoLast)
      const targetId = typeof canonicalArgs[0] === 'string'
        ? canonicalArgs[0]
        : (canonicalArgs[0]?.targetId || canonicalArgs[0]?.agentId || null);
      const target = targetId && !parseStepAgentIdRef(targetId) ? findObjectByAgentId(sceneManager, agent, targetId) : null;
      const highlightColor = step.risk?.requiresSeparateDestructive ? 0xef4444 : 0xf59e0b;
      if (target && this._addBoxHighlight(root, worldBoundsOf(target), highlightColor, 0.18)) {
        if (toolId === 'cad.boolean' && canonicalArgs[0]?.toolId && !parseStepAgentIdRef(canonicalArgs[0].toolId)) {
          const toolObj = findObjectByAgentId(sceneManager, agent, canonicalArgs[0].toolId);
          if (toolObj) this._addBoxHighlight(root, worldBoundsOf(toolObj), canonicalArgs[0].removeTool ? 0xef4444 : 0x38bdf8, 0.16);
        }
        precisions.add('approx_highlight');
        affectedCount += 1;
        items.push({ stepIndex, toolId, precision: 'approx_highlight', label: step.summary });
      } else {
        precisions.add('summary_only');
        items.push({ stepIndex, toolId, precision: 'summary_only', label: step.summary });
      }
    }

    if (scene && root.children.length > 0) {
      const overlay = new THREE.Scene();
      overlay.add(root);
      if (engine) engine.voicePreviewScene = overlay;
      this._root = root;
      this._scene = overlay;
      this._engine = engine || null;
      this._stats.renderCount += 1;
      try { engine?.requestRender?.(); } catch (_) {}
    }

    const precision = precisions.has('exact_ghost') && precisions.size === 1
      ? 'exact_ghost'
      : (precisions.has('exact_highlight') && precisions.size === 1
        ? 'exact_highlight'
        : (root.children.length > 0 ? 'approx_preview' : 'summary_only'));

    this._summary = {
      planId: plan.planId,
      revision: plan.revision,
      visible: Boolean(this._root && this._root.parent),
      meshCount: root.children.length,
      precision,
      swatchColor,
      affectedCount,
      items,
    };
    return this.summary;
  }

  clear() {
    if (this._root) {
      try { this._root.removeFromParent(); } catch (_) {}
      this._root = null;
    }
    for (const geo of this._ownedGeometries) {
      try { geo.dispose?.(); } catch (_) {}
      this._stats.disposedGeos += 1;
    }
    this._ownedGeometries.clear();
    for (const mat of this._ownedMaterials) {
      try { mat.dispose?.(); } catch (_) {}
      this._stats.disposedMats += 1;
    }
    this._ownedMaterials.clear();
    const eng = this._engine;
    if (eng && eng.voicePreviewScene === this._scene) delete eng.voicePreviewScene;
    this._scene = null;
    this._engine = null;
    this._summary = null;
    this._stats.clearCount += 1;
    if (eng) {
      try { eng.requestRender?.(); } catch (_) {}
    }
  }
}

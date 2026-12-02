/**
 * @file shading.js
 * @description Blender-parity Surface Shading Manager:
 * - Shade Smooth
 * - Shade Flat
 * - Shade Auto Smooth (Angle threshold degrees)
 * - Integration with undo/redo and userData persistence
 */

import * as THREE from 'three';
import { computeAutoSmoothNormals, flipNormals, recalculateNormals } from './geometry/normals.js';

export const SHADING_MODES = {
  SMOOTH: 'smooth',
  FLAT: 'flat',
  AUTO: 'auto'
};

/**
 * Sets the surface shading mode of a mesh.
 * @param {THREE.Mesh} mesh
 * @param {'smooth'|'flat'|'auto'} mode
 * @param {Object} [options]
 * @param {number} [options.angleDeg=30] Auto-smooth angle threshold in degrees
 * @param {Object} [options.sceneManager] SceneManager for undo/redo
 * @returns {THREE.Mesh}
 */
export function setMeshShading(mesh, mode, options = {}) {
  if (!mesh || !mesh.isMesh || !mesh.geometry) return mesh;

  const { angleDeg = 30, sceneManager = null } = options;
  const currentShading = mesh.userData.shading || { mode: 'smooth', angleDeg: 30 };

  const oldGeom = mesh.geometry.clone();
  let newGeom;

  if (mode === SHADING_MODES.FLAT) {
    // Flat shading: convert to non-indexed and compute flat face normals
    newGeom = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
    newGeom.computeVertexNormals();
  } else if (mode === SHADING_MODES.AUTO) {
    // Auto-smooth with angle threshold
    const rad = (angleDeg * Math.PI) / 180.0;
    newGeom = computeAutoSmoothNormals(mesh.geometry, rad);
  } else {
    // Smooth shading: average normals across coincident spatial vertices even if geometry was
    // previously split/non-indexed (e.g. Flat -> Smooth transition).
    newGeom = computeAutoSmoothNormals(mesh.geometry, Math.PI);
  }

  // Update mesh geometry and metadata
  const prevGeometry = mesh.geometry;
  const nextGeometry = newGeom;
  const oldShading = { ...currentShading };
  const newShading = { mode, angleDeg };
  const sm = sceneManager || ((typeof window !== 'undefined' && options.recordUndo !== false) ? window.sceneManager : null);

  if (oldGeom && oldGeom !== prevGeometry && oldGeom !== nextGeometry) {
    oldGeom.dispose();
  }

  mesh.geometry = nextGeometry;
  mesh.userData.shading = { ...newShading };

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('blender:shadingChanged', { detail: { mesh, mode, angleDeg } }));
  }

  if (sm && typeof sm.recordExecutedCommand === 'function' && options.recordUndo !== false) {
    const applyState = (geom, shadingState) => {
      if (mesh.geometry !== geom) mesh.geometry = geom;
      mesh.userData.shading = { ...shadingState };
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('blender:shadingChanged', {
          detail: { mesh, mode: shadingState.mode, angleDeg: shadingState.angleDeg },
        }));
      }
    };
    sm.recordExecutedCommand({
      name: `Set Shading: ${mode}`,
      execute() { applyState(nextGeometry, newShading); },
      redo() { applyState(nextGeometry, newShading); },
      undo() { applyState(prevGeometry, oldShading); },
      dispose() {
        if (prevGeometry && mesh.geometry !== prevGeometry) prevGeometry.dispose();
        if (nextGeometry && nextGeometry !== prevGeometry && mesh.geometry !== nextGeometry) nextGeometry.dispose();
      },
    });
  } else if (prevGeometry && prevGeometry !== nextGeometry) {
    prevGeometry.dispose();
  }

  return mesh;
}

function _applyGeometryWithUndo(mesh, nextGeometry, label, options = {}) {
  const prevGeometry = mesh.geometry;
  if (!nextGeometry || nextGeometry === prevGeometry) return mesh;

  const { sceneManager = null, recordUndo = true } = options || {};
  const sm = sceneManager || ((typeof window !== 'undefined' && recordUndo !== false) ? window.sceneManager : null);

  const dispatchChanged = () => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('blender:geometryChanged', { detail: { mesh } }));
    }
  };
  const applyGeometry = (geom, isHistoryReplay = false) => {
    if (mesh.geometry !== geom) mesh.geometry = geom;
    if (isHistoryReplay && typeof window !== 'undefined' && window.editMode?.isActive && window.editMode.targetMesh === mesh) {
      window.editMode._buildTopology?.(mesh);
      window.editMode.updateVisuals?.();
    }
    dispatchChanged();
  };

  mesh.geometry = nextGeometry;
  dispatchChanged();

  if (sm && typeof sm.recordExecutedCommand === 'function' && recordUndo !== false) {
    sm.recordExecutedCommand({
      name: label,
      execute() { applyGeometry(nextGeometry, true); },
      redo() { applyGeometry(nextGeometry, true); },
      undo() { applyGeometry(prevGeometry, true); },
      dispose() {
        if (prevGeometry && mesh.geometry !== prevGeometry) prevGeometry.dispose();
        if (nextGeometry && nextGeometry !== prevGeometry && mesh.geometry !== nextGeometry) nextGeometry.dispose();
      },
    });
  } else if (prevGeometry && prevGeometry !== nextGeometry) {
    prevGeometry.dispose();
  }
  return mesh;
}

/**
 * Flips the normals of a mesh and inverts triangle winding.
 * @param {THREE.Mesh} mesh
 * @param {Object} [options]
 */
export function flipMeshNormals(mesh, options = {}) {
  if (!mesh || !mesh.isMesh || !mesh.geometry) return;
  const flipped = flipNormals(mesh.geometry);
  _applyGeometryWithUndo(mesh, flipped, 'Flip Normals', options);
}

/**
 * Recalculates normals to point consistently outside or inside.
 * @param {THREE.Mesh} mesh
 * @param {boolean} [inside=false]
 * @param {Object} [options]
 */
export function recalculateMeshNormals(mesh, inside = false, options = {}) {
  if (!mesh || !mesh.isMesh || !mesh.geometry) return;
  let isInside = inside;
  let opts = options;
  if (typeof isInside === 'object' && isInside !== null) {
    opts = isInside;
    isInside = false;
  }
  const recalced = recalculateNormals(mesh.geometry, Boolean(isInside));
  _applyGeometryWithUndo(mesh, recalced, isInside ? 'Recalculate Normals Inside' : 'Recalculate Normals Outside', opts);
}

/**
 * Returns current shading state of a mesh.
 * @param {THREE.Mesh} mesh
 * @returns {{ mode: 'smooth'|'flat'|'auto', angleDeg: number }}
 */
export function getShadingState(mesh) {
  return mesh?.userData?.shading || { mode: 'smooth', angleDeg: 30 };
}

// Aliases for parity
export const setShadingMode = setMeshShading;
export const flipNormalsMesh = flipMeshNormals;


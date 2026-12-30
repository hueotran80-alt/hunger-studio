/**
 * Web Blender Studio - Unified Raster Renderer
 * High-fidelity PBR raster frame renderer with post-processing (AO, Bloom, DOF, AgX Tone Mapping),
 * viewport presets (Fast / Studio / Cinematic), still captures, and environment raw source parity.
 * File: js/render/raster-renderer.js
 */

import * as THREE from 'three';
import { PostProcessingManager, POST_PRESETS } from './post-processing.js';
import { applyCameraProjectionForAspect } from '../core/camera-manager.js';
import { withSceneLighting } from './studio-lighting.js';
import { cameraForStill } from './still-camera.js';

// Three queues transmission with alpha blending on both node backends.
// An opaque refractor writes depth and colour, so establish its depth before
// compositing BLEND fragments. Mesh centres cannot order intersecting surfaces.
function writesTransmissionDepth(m) {
  return !m.transparent && m.depthWrite && m.depthTest &&
    (m.transmission > 0 || m.transmissionNode?.isNode === true);
}

function sortTransparent(a, b) {
  return a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder ||
    writesTransmissionDepth(b.material) - writesTransmissionDepth(a.material) ||
    b.z - a.z || a.id - b.id;
}

export const VIEWPORT_OVERLAY_NAMES = new Set([
  'Floor_Grid', 'Selection_Helpers', 'ModalTransform_Helpers',
  'Blender_3D_Cursor', 'Blender_Measure_Helper', 'EditMode_GizmoProxy',
  'Camera.Frustum',
]);

/**
 * Collects viewport overlay/helper/gizmo objects that must be excluded from off-screen
 * stills and video frames while keeping renderable stage/backdrop/sky domes intact.
 * @param {THREE.Object3D} scene
 * @param {Array<THREE.Object3D>} [extraHelpers=[]]
 * @returns {Array<THREE.Object3D>}
 */
export function collectViewportHelpersToHide(scene, extraHelpers = []) {
  const collected = [];
  if (Array.isArray(extraHelpers)) {
    for (let i = 0; i < extraHelpers.length; i++) {
      if (extraHelpers[i]) collected.push(extraHelpers[i]);
    }
  }
  if (!scene) return collected;

  const checkAndCollect = (child) => {
    if (!child || !child.visible) return;
    const isStage = Boolean(child.userData?.isRenderableStage) ||
      child.name === 'Studio_Cyclorama_Backdrop' ||
      child.name === 'Procedural_Sky_Dome';
    const isOverlay =
      VIEWPORT_OVERLAY_NAMES.has(child.name) ||
      child.isTransformControls ||
      child.isTransformControlsRoot ||
      child.type === 'TransformControlsGizmo' ||
      child.type === 'TransformControlsPlane' ||
      /Helper$/.test(child.type || '') ||
      (!isStage &&
        child.name !== 'Scene_Collection' &&
        child.userData &&
        (child.userData.isHelper ||
          child.userData.isGizmo ||
          child.userData.isCameraPart ||
          child.userData.isLightHelper ||
          (child.userData.isSystemObject && (!child.children || child.children.length === 0))));
    if (isOverlay) {
      collected.push(child);
    }
  };

  if (typeof scene.traverse === 'function') {
    scene.traverse(checkAndCollect);
  } else if (Array.isArray(scene.children)) {
    for (const child of scene.children) checkAndCollect(child);
  }
  return collected;
}

/**
 * Temporarily hides viewport overlays around a synchronous render callback and guarantees
 * exact `.visible` restoration even if rendering throws.
 */
export function withHiddenViewportHelpers(scene, extraHelpers, fn) {
  const toHide = collectViewportHelpersToHide(scene, extraHelpers);
  const prevVisibilities = new Map();
  for (let i = 0; i < toHide.length; i++) {
    const obj = toHide[i];
    if (obj && !prevVisibilities.has(obj)) {
      prevVisibilities.set(obj, obj.visible);
      obj.visible = false;
    }
  }
  try {
    return fn();
  } finally {
    prevVisibilities.forEach((vis, obj) => {
      obj.visible = vis;
    });
  }
}

export class RasterRenderer {
  /**
   * @param {Object} options
   * @param {THREE.WebGLRenderer} options.renderer
   * @param {THREE.Scene} options.scene
   * @param {THREE.Camera} options.camera
   * @param {string} [options.preset='studio']
   */
  constructor(options = {}) {
    this.engine = options.engine;
    this.renderer = options.renderer;
    this.scene = options.scene;
    this.camera = options.camera;

    this.preset = options.preset || POST_PRESETS.STUDIO;

    // Post processing pipeline
    this.postProcessing = null;
    if (options.captureOnly) return;
    if (this.renderer && this.scene && this.camera) {
      try {
        this.postProcessing = new PostProcessingManager({
          renderer: this.renderer,
          scene: this.scene,
          camera: this.camera,
          preset: this.preset,
        });
      } catch (err) {
        console.warn('[RasterRenderer] Could not initialize post processing manager:', err);
        this.postProcessing = null;
      }
    }

    // Configure renderer defaults if available
    this._configureRendererDefaults();
  }

  _configureRendererDefaults() {
    if (!this.renderer) return;

    if (this.renderer.isWebGPURenderer) this.renderer.setTransparentSort?.(sortTransparent);

    // Shadow setup
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    // Viewport overlay preservation (ViewHelper gizmo, transform controls)
    this.renderer.autoClear = false;

    // Blender 4.x AgX tone mapping
    if (THREE.AgXToneMapping !== undefined) {
      this.renderer.toneMapping = THREE.AgXToneMapping;
    } else if (THREE.ACESFilmicToneMapping !== undefined) {
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    }
    this.renderer.toneMappingExposure = 1.0;
  }

  /**
   * Switches look-dev preset ('fast', 'studio', 'cinematic').
   * @param {string} preset
   */
  setPreset(preset) {
    this.preset = preset;
    if (this.postProcessing) {
      this.postProcessing.applyPreset(preset);
    }
  }

  /**
   * Updates camera and scene references.
   * @param {THREE.Camera} camera
   * @param {THREE.Scene} [scene]
   */
  updateCameraAndScene(camera, scene) {
    this.camera = camera;
    if (scene) this.scene = scene;
    if (this.postProcessing) {
      this.postProcessing.updateCameraAndScene(camera, scene);
    }
  }

  /**
   * Updates render resolution.
   * @param {number} width
   * @param {number} height
   * @param {number} [pixelRatio]
   */
  setSize(width, height, pixelRatio) {
    if (this.postProcessing) {
      this.postProcessing.setSize(width, height, pixelRatio);
    }
  }

  /**
   * Sets environment on scene while preserving the raw equirect source for path-tracing.
   * @param {THREE.Scene} scene
   * @param {Object} options
   * @param {THREE.Texture} options.pmremTexture Pre-filtered radiance map for fast raster IBL
   * @param {THREE.Texture|HTMLCanvasElement|string} [options.rawSource] Unfiltered raw equirect source
   * @param {number} [options.rotation=0] Rotation in radians
   * @param {number} [options.intensity=1.0] Environment lighting intensity
   * @param {boolean} [options.asBackground=false] Also assign to scene.background
   */
  setEnvironment(scene, options = {}) {
    if (!scene) return;
    const {
      pmremTexture = null,
      rawSource = null,
      rotation = 0,
      intensity = 1.0,
      asBackground = false,
    } = options;

    scene.environment = pmremTexture;

    // Three.js r160+ environment rotation and intensity properties (Euler for pathtrace-scene compatibility)
    if (scene.environmentRotation?.isEuler) {
      scene.environmentRotation.y = rotation;
    } else {
      scene.environmentRotation = new THREE.Euler(0, rotation, 0);
    }
    if (scene.environmentIntensity !== undefined) {
      scene.environmentIntensity = intensity;
    }

    if (asBackground && pmremTexture) {
      scene.background = pmremTexture;
      if (scene.backgroundRotation?.isEuler) {
        scene.backgroundRotation.y = rotation;
      } else {
        scene.backgroundRotation = new THREE.Euler(0, rotation, 0);
      }
      if (scene.backgroundIntensity !== undefined) {
        scene.backgroundIntensity = intensity;
      }
    }

    // Preserve raw equirect source in userData for Path-Tracing & Phase 6
    scene.userData = scene.userData || {};
    scene.userData.rawEnvironmentSource = rawSource || pmremTexture;
    scene.userData.environmentRotation = rotation;
    scene.userData.environmentIntensity = intensity;
  }

  /**
   * Renders a single frame. Used for real-time viewport, timeline playback, and frame export.
   * @param {Object} [options]
   * @param {THREE.Scene} [options.scene]
   * @param {THREE.Camera} [options.camera]
   * @param {THREE.WebGLRenderTarget} [options.target=null]
   * @param {number} [options.delta=0.016]
   * @param {boolean} [options.hideHelpers=false]
   * @param {Array<THREE.Object3D>} [options.helpersToHide=[]]
   */
  renderFrame(options = {}) {
    return withSceneLighting(this.engine, options.scene || this.scene, this.renderer,
      () => this._renderFrame(options));
  }

  _renderFrame(options) {
    const sc = options.scene || this.scene;
    const cam = options.camera || this.camera;
    const target = options.target || null;
    const delta = options.delta !== undefined ? options.delta : 0.016;
    const hideHelpers = !!options.hideHelpers;
    const helpersToHide = hideHelpers
      ? collectViewportHelpersToHide(sc, options.helpersToHide || [])
      : [...(options.helpersToHide || [])];

    // Helper visibility toggle
    const prevVisibilities = new Map();
    for (let i = 0; i < helpersToHide.length; i++) {
      const obj = helpersToHide[i];
      if (obj && !prevVisibilities.has(obj)) {
        prevVisibilities.set(obj, obj.visible);
        obj.visible = false;
      }
    }

    const prevRenderTarget = this.renderer.getRenderTarget();
    const prevPostCam = this.postProcessing?.camera;
    const prevPostScene = this.postProcessing?.scene;
    const postSwapped = Boolean(
      !target &&
      this.postProcessing &&
      this.postProcessing.enabled &&
      this.preset !== POST_PRESETS.FAST &&
      (cam !== prevPostCam || sc !== prevPostScene)
    );

    try {
      if (target || !this.postProcessing?.enabled || this.preset === POST_PRESETS.FAST) {
        if (target) this.renderer.setRenderTarget(target);
        // Clear in the WebGPU scene pass, then restore overlay state.
        if (this.renderer.isWebGPURenderer) {
          const prevAutoClear = this.renderer.autoClear;
          this.renderer.autoClear = true;
          try { this.renderer.render(sc, cam); } finally { this.renderer.autoClear = prevAutoClear; }
        } else {
          this.renderer.clear();
          this.renderer.render(sc, cam);
        }
      } else {
        if (postSwapped) this.postProcessing.updateCameraAndScene(cam, sc);
        this.postProcessing.render(delta, hideHelpers);
      }
    } finally {
      if (postSwapped && prevPostCam && prevPostScene) {
        this.postProcessing.updateCameraAndScene(prevPostCam, prevPostScene);
      }
      if (target) {
        this.renderer.setRenderTarget(prevRenderTarget);
      }
      // Restore helper visibility
      prevVisibilities.forEach((vis, obj) => {
        obj.visible = vis;
      });
    }
  }

  /**
   * High-resolution still capture with post-processing and helper hiding.
   * @param {THREE.Scene} scene
   * @param {THREE.Camera} camera
   * @param {Object} [options]
   * @param {number} [options.width]
   * @param {number} [options.height]
   * @param {string} [options.mimeType='image/png']
   * @param {number} [options.quality=0.95]
   * @param {string} [options.preset] Override preset for capture (e.g. 'cinematic')
   * @param {boolean} [options.transparent=false]
   * @param {Array<THREE.Object3D>} [options.helpersToHide=[]]
   * @returns {string} Data URL
   */
  captureStill(scene, camera, options = {}) {
    const sc = scene || this.scene;
    const source = camera || this.camera;
    const {
      width = null,
      height = null,
      mimeType = 'image/png',
      quality = 0.95,
      preset = this.preset,
      transparent = false,
      helpersToHide = [],
    } = options;

    if (!this.renderer || !sc || !source) return '';
    this.engine?.viewportGovernor?.prepareCapture?.(source);

    const r = this.renderer;
    const cam = cameraForStill(source, r);
    const target = r.getRenderTarget?.() || null;
    const face = r.getActiveCubeFace?.(), level = r.getActiveMipmapLevel?.();
    const viewport = r.getViewport?.(new THREE.Vector4());
    const scissor = r.getScissor?.(new THREE.Vector4());
    const clipped = r.getScissorTest?.();
    const suppressed = Boolean(this.postProcessing?._suppressDof);
    const origSize = new THREE.Vector2();
    this.renderer.getSize(origSize);
    const origPixelRatio = typeof this.renderer.getPixelRatio === 'function' ? this.renderer.getPixelRatio() : 1;
    const origPreset = this.preset;
    const origAspect = cam.aspect;
    const origFov = cam.fov;
    const origView = cam.view ? { ...cam.view } : null;
    const origOrthoLeft = cam.left;
    const origOrthoRight = cam.right;
    const origBackground = sc.background;
    const origClearAlpha = typeof this.renderer.getClearAlpha === 'function' ? this.renderer.getClearAlpha() : 1;
    const origClearColor = typeof this.renderer.getClearColor === 'function'
      ? this.renderer.getClearColor(new THREE.Color())
      : null;
    const targetWidth = Math.max(1, Math.floor(width || origSize.x || 1));
    const targetHeight = Math.max(1, Math.floor(height || origSize.y || 1));
    const hasExplicitSize = Boolean(width || height);
    const needsResize = targetWidth !== origSize.x || targetHeight !== origSize.y || (hasExplicitSize && origPixelRatio !== 1);

    const savedLOD = this.engine?.lodManager?.forceLOD0?.();
    try {
      if (target) r.setRenderTarget(null);
      r.setScissorTest?.(false);
      if (preset && preset !== this.preset) {
        this.setPreset(preset);
      }

      if (transparent) {
        sc.background = null;
        this.postProcessing?.setDofSuppressed?.(true);
        if (typeof this.renderer.setClearAlpha === 'function') {
          this.renderer.setClearAlpha(0);
        }
      }

      if (needsResize) {
        if (typeof this.renderer.setPixelRatio === 'function') {
          this.renderer.setPixelRatio(1);
        }
        this.renderer.setSize(targetWidth, targetHeight, false);
        if (this.postProcessing) {
          this.postProcessing.setSize(targetWidth, targetHeight, 1);
        }
        const nextAspect = targetWidth / targetHeight;
        if (cam.isPerspectiveCamera) {
          applyCameraProjectionForAspect(cam, nextAspect);
        } else if (cam.isOrthographicCamera && Number.isFinite(cam.top) && Number.isFinite(cam.bottom)) {
          const halfH = Math.abs(cam.top - cam.bottom) * 0.5;
          const midX = (origOrthoLeft + origOrthoRight) * 0.5;
          cam.left = midX - halfH * nextAspect;
          cam.right = midX + halfH * nextAspect;
          cam.updateProjectionMatrix();
        }
      }

      r.setViewport?.(0, 0, targetWidth, targetHeight);
      this.renderFrame({
        scene: sc,
        camera: cam,
        hideHelpers: true,
        helpersToHide,
        delta: 0.016,
      });

      return this.renderer.domElement.toDataURL(mimeType, quality);
    } finally {
      this.engine?.lodManager?.restoreLODs?.(savedLOD);
      if (transparent) {
        sc.background = origBackground;
        this.postProcessing?.setDofSuppressed?.(suppressed);
        this.postProcessing?._syncDofWithCamera?.(cam);
        if (typeof this.renderer.setClearColor === 'function' && origClearColor) {
          this.renderer.setClearColor(origClearColor, origClearAlpha);
        } else if (typeof this.renderer.setClearAlpha === 'function') {
          this.renderer.setClearAlpha(origClearAlpha);
        }
      }
      if (needsResize) {
        if (typeof this.renderer.setPixelRatio === 'function') {
          this.renderer.setPixelRatio(origPixelRatio);
        }
        this.renderer.setSize(origSize.x, origSize.y, false);
        if (this.postProcessing) {
          this.postProcessing.setSize(origSize.x, origSize.y, origPixelRatio);
        }
        if (cam.isPerspectiveCamera) {
          cam.aspect = origAspect;
          cam.fov = origFov;
          cam.view = origView;
          cam.updateProjectionMatrix();
        } else if (cam.isOrthographicCamera) {
          cam.left = origOrthoLeft;
          cam.right = origOrthoRight;
          cam.updateProjectionMatrix();
        }
      }
      if (origPreset !== this.preset) {
        this.setPreset(origPreset);
      }
      r.setRenderTarget?.(target, face, level);
      if (viewport) r.setViewport(viewport);
      if (scissor) r.setScissor(scissor);
      if (clipped !== undefined) r.setScissorTest(clipped);
      this.engine?.requestRender?.();
    }
  }

  /**
   * Disposes post-processing and renderer references.
   */
  dispose() {
    if (this.postProcessing) {
      this.postProcessing.dispose();
      this.postProcessing = null;
    }
    this.renderer = null;
    this.scene = null;
    this.camera = null;
  }
}

// Exporters can also be bound directly to a Three renderer without an Engine.
// Reuse the same capture transaction without reconfiguring renderer defaults.
export function captureRawStill(renderer, scene, camera, options) {
  const raster = new RasterRenderer({ renderer, scene, camera, preset: POST_PRESETS.FAST, captureOnly:true });
  // Bare Three renderers bypass Studio defaults. Respect caller-owned sorting.
  const install = renderer?.isWebGPURenderer && renderer._transparentSort === null;
  if (install) renderer.setTransparentSort(sortTransparent);
  try {
    return raster.captureStill(scene, camera, options);
  } finally {
    if (install) renderer.setTransparentSort(null);
  }
}

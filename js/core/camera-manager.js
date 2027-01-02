/**
 * @file camera-manager.js
 * @description Scene camera objects, look-through view and camera helpers.
 */

import * as THREE from 'three';
import { borrowCameraFrame, returnCameraFrame } from './camera-frame.js';
import { TransformCommand } from './scene-manager.js';

const DEFAULT_SENSOR_WIDTH_MM = 36;
const DEFAULT_SENSOR_HEIGHT_MM = 24;
const DEFAULT_FOCAL_LENGTH_MM = 50;

const clampNumber = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
};

export function resolveCameraSensorDimensions(camera, aspectOverride = null) {
  const ud = camera?.userData || {};
  const width = clampNumber(ud.sensorWidthMm, 1, 100, DEFAULT_SENSOR_WIDTH_MM);
  const height = clampNumber(ud.sensorHeightMm, 1, 100, DEFAULT_SENSOR_HEIGHT_MM);
  const rawAspect = aspectOverride !== null ? aspectOverride : camera?.aspect;
  const aspect = Number.isFinite(rawAspect) && rawAspect > 0 ? rawAspect : 1;
  const fit = ['vertical', 'horizontal', 'auto'].includes(ud.sensorFit) ? ud.sensorFit : 'vertical';
  if (fit === 'horizontal') return { width, height: width / aspect, fit };
  if (fit === 'auto') {
    // Blender Sensor Fit = Auto maps sensorWidth onto whichever frame side is larger
    // (landscape: horizontal = sensorWidth; portrait: vertical = sensorWidth), keeping FOV continuous at 1:1.
    return aspect >= 1
      ? { width, height: width / aspect, fit }
      : { width: width * aspect, height: width, fit };
  }
  return { width: height * aspect, height, fit };
}

export function applyCameraProjectionForAspect(camera, aspect) {
  if (!camera || !camera.isPerspectiveCamera) return false;
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : (camera.aspect || 1);
  camera.aspect = safeAspect;
  const ud = camera.userData || {};
  const hasOptics = Boolean(ud.isCameraData || Number.isFinite(Number(ud.focalLengthMm)) || ud.sensorFit || ud.shiftX || ud.shiftY);
  if (hasOptics) {
    const dims = resolveCameraSensorDimensions(camera, safeAspect);
    const activeSensor = dims.height;
    if (Number.isFinite(Number(ud.focalLengthMm)) && Number(ud.focalLengthMm) > 0) {
      const fl = clampNumber(ud.focalLengthMm, 8, 300, DEFAULT_FOCAL_LENGTH_MM);
      camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(activeSensor / (2 * Math.max(1, fl))));
    }
    const shiftX = clampNumber(ud.shiftX, -1, 1, 0);
    const shiftY = clampNumber(ud.shiftY, -1, 1, 0);
    camera.clearViewOffset?.();
    if (Math.abs(shiftX) > 1e-6 || Math.abs(shiftY) > 1e-6) {
      const fullHeight = 1000;
      const fullWidth = fullHeight * safeAspect;
      camera.setViewOffset(fullWidth, fullHeight, shiftX * fullWidth, -shiftY * fullHeight, fullWidth, fullHeight);
    }
  }
  camera.updateProjectionMatrix();
  return true;
}

export class CameraManager {
  constructor(engine, options = {}) {
    this.engine = engine;
    this.sceneManager = options.sceneManager || engine.sceneManager || null;
    this.cameras = [];
    this.activeCamera = null;
    this.lookingThrough = null;
    this.lockToView = false;
    this._savedView = null;
    this._lastFrameTarget = null;
    this._overlay = null;
    this._lockControlsCleanup = null;

    if (this.sceneManager) {
      this.sceneManager.on('objectAdded', ({ object }) => this._adoptTree(object));
      this.sceneManager.on('objectRemoved', ({ object }) => this._onObjectRemoved(object));
      this.sceneManager.on('selectionChanged', (payload) => {
        const candidates = Array.isArray(payload.selected) && payload.selected.length
          ? payload.selected
          : (payload.active ? [payload.active] : []);
        const target = candidates.find((object) => this._isFrameableRoot(object));
        if (target) this._lastFrameTarget = target;
        this._syncHelpers(payload.active);
      });
      this.sceneManager.on('historyChanged', () => this._refreshHelperGeometry());
      this.sceneManager.on('sceneCleared', () => this._onSceneCleared());
      this._adoptTree(this.sceneManager.rootContainer);
    }
  }

  _aspect() {
    const camera = this.engine.camera;
    return camera?.isOrthographicCamera
      ? (camera.right - camera.left) / (camera.top - camera.bottom)
      : camera?.aspect ?? 1.0;
  }

  /**
   * Creates a camera object (body mesh + PerspectiveCamera + helper).
   * The returned Group is what gets registered/selected in the Outliner.
   */
  createCamera(options = {}) {
    const sm = this.sceneManager;
    if (!sm) return null;

    const {
      name = 'Camera',
      position = { x: 6, y: 4, z: 8 },
      target = { x: 0, y: 1, z: 0 },
      fov = 50,
      focalLength = null,
      near = 0.1,
      far = 2000,
      sensorWidth = DEFAULT_SENSOR_WIDTH_MM,
      sensorHeight = DEFAULT_SENSOR_HEIGHT_MM,
      sensorFit = 'vertical',
      shiftX = 0,
      shiftY = 0,
      focusDistance = 5,
      apertureFstop = 0,
      dof = false,
      frameFillRatio = 0.8,
      makeActive = true
    } = options;

    const group = new THREE.Group();
    group.name = name;
    group.userData.isCameraObject = true;

    const camera = new THREE.PerspectiveCamera(fov, this._aspect(), near, far);
    camera.name = `${name}.Data`;
    camera.userData.isCameraData = true;
    camera.userData.selectable = false;
    camera.userData.sensorWidthMm = clampNumber(sensorWidth, 1, 100, DEFAULT_SENSOR_WIDTH_MM);
    camera.userData.sensorHeightMm = clampNumber(sensorHeight, 1, 100, DEFAULT_SENSOR_HEIGHT_MM);
    camera.userData.sensorFit = ['vertical', 'horizontal', 'auto'].includes(sensorFit) ? sensorFit : 'vertical';
    camera.userData.shiftX = clampNumber(shiftX, -1, 1, 0);
    camera.userData.shiftY = clampNumber(shiftY, -1, 1, 0);
    camera.userData.focusDistance = clampNumber(focusDistance, 0.01, 10000, 5);
    camera.userData.apertureFstop = clampNumber(apertureFstop, 0, 64, 0);
    camera.userData.dofEnabled = Boolean(dof);
    camera.userData.frameFillRatio = clampNumber(frameFillRatio, 0.3, 0.95, 0.8);
    camera.userData.focalLengthMm = focalLength
      ? clampNumber(focalLength, 8, 300, DEFAULT_FOCAL_LENGTH_MM)
      : null;
    group.add(camera);

    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0x3a3f46,
      roughness: 0.55,
      metalness: 0.45
    });
    const lensMat = new THREE.MeshStandardMaterial({
      color: 0x1b1f24,
      roughness: 0.25,
      metalness: 0.85,
      emissive: 0x0b2230
    });

    const body = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.34, 0.62), bodyMat);
    body.name = `${name}.Body`;
    body.castShadow = false;
    body.receiveShadow = false;
    body.userData.isCameraBody = true;
    body.userData.isCameraPart = true;
    body.userData.isHelper = true;
    body.userData.selectable = false;
    group.add(body);
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.17, 0.28, 20), lensMat);
    lens.name = `${name}.Lens`;
    lens.rotation.x = Math.PI / 2;
    lens.position.z = -0.4;
    lens.userData.isCameraBody = true;
    lens.userData.isCameraPart = true;
    lens.userData.isHelper = true;
    lens.userData.selectable = false;
    group.add(lens);

    // View direction indicator (small cone in front of the lens)
    const dirIndicator = new THREE.Mesh(
      new THREE.ConeGeometry(0.07, 0.2, 12),
      new THREE.MeshBasicMaterial({ color: 0x4a9eff, transparent: true, opacity: 0.85 })
    );
    dirIndicator.name = `${name}.Aim`;
    dirIndicator.rotation.x = -Math.PI / 2;
    dirIndicator.position.z = -0.62;
    dirIndicator.userData.isCameraBody = true;
    dirIndicator.userData.isCameraPart = true;
    dirIndicator.userData.isHelper = true;
    dirIndicator.userData.selectable = false;
    group.add(dirIndicator);

    group.position.set(position.x, position.y, position.z);
    this._orientGroupTowards(group, new THREE.Vector3(target.x, target.y, target.z));

    sm.addObject(group, null, true, true);

    // objectAdded (undo/redo redo path included) creates the registry entry.
    const entry = this.cameras.find(e => e.group === group) || this._adoptCameraObject(group);
    this.applyOptics(entry, {}, false);

    if (makeActive || !this.activeCamera) {
      this.setActiveCamera(group);
    }

    this._syncHelpers(sm.getActiveObject ? sm.getActiveObject() : group);
    window.dispatchEvent(new CustomEvent('blender:cameraChanged', {
      detail: { camera: group, cameras: this.cameras.map(c => c.group) }
    }));
    return group;
  }

  getCameraEntry(object) {
    if (!object) return null;
    let node = object;
    while (node) {
      if (node.isCamera || node.userData?.isCameraObject) {
        const entry = this.cameras.find(e => e.group === node || e.camera === node);
        if (entry) return entry;
      }
      node = node.parent;
    }
    return null;
  }

  getActiveCameraObject() {
    return this.activeCamera && this.activeCamera.parent ? this.activeCamera : null;
  }

  getActiveCameraData() {
    const entry = this.cameras.find(e => e.group === this.getActiveCameraObject());
    return entry ? entry.camera : null;
  }

  setActiveCamera(cameraGroup) {
    if (!this.cameras.some(e => e.group === cameraGroup)) return false;
    this.activeCamera = cameraGroup;
    this._syncDof(this.getCameraEntry(this.lookingThrough));
    this._syncHelpers(this.sceneManager?.getActiveObject?.());
    window.dispatchEvent(new CustomEvent('blender:cameraChanged', {
      detail: { camera: cameraGroup, cameras: this.cameras.map(c => c.group) }
    }));
    return true;
  }

  /**
   * Enter/leave the selected (or active) camera view.
   */
  toggleViewCamera(cameraObject = null) {
    if (this.lookingThrough) {
      this.exitCameraView();
      return false;
    }
    const entry = this.getCameraEntry(cameraObject) ||
      this.cameras.find(e => e.group === this.getActiveCameraObject()) ||
      this.cameras[0];
    if (!entry) {
      // No camera in the scene yet: create one framing the origin.
      const created = this.createCamera();
      if (!created) return false;
      return this.enterCameraView(created);
    }
    return this.enterCameraView(entry.group);
  }

  enterCameraView(cameraObject) {
    const entry = this.getCameraEntry(cameraObject);
    if (!entry || !this.engine) return false;

    if (this.lookingThrough) this.exitCameraView();

    const prevCam = this.engine.camera;
    this._savedView = {
      camera: prevCam,
      position: prevCam?.position ? prevCam.position.clone() : new THREE.Vector3(),
      quaternion: prevCam?.quaternion ? prevCam.quaternion.clone() : new THREE.Quaternion(),
      up: prevCam?.up ? prevCam.up.clone() : new THREE.Vector3(0, 1, 0),
      zoom: typeof prevCam?.zoom === 'number' ? prevCam.zoom : 1,
      target: this.engine.controls ? this.engine.controls.target.clone() : new THREE.Vector3(),
      controlsEnabled: this.engine.controls ? this.engine.controls.enabled : true
    };

    const cam = entry.camera;
    if (entry.group === cam) borrowCameraFrame(cam);
    this.applyProjection(entry, true);
    cam.updateWorldMatrix(true,false);

    this.engine.camera = cam;
    window.camera = cam;
    this.engine.rasterRenderer?.updateCameraAndScene?.(cam, this.engine.scene);
    if (this.engine.controls) this.engine.controls.enabled = false;
    if (this.engine.transformControls) {
      this.engine.transformControls.camera = cam;
      this.engine.transformControls.updateMatrixWorld?.();
    }
    if (this.engine.viewHelper) this.engine.viewHelper.visible = false;

    // Hide the camera's own body/lens/aim meshes, otherwise they sit right in
    // front of the sensor and block the view.
    this._setCameraPartsVisible(entry, false);

    entry.helper.visible = false;
    this.lookingThrough = entry.group;
    this.setActiveCamera(entry.group);
    this._syncDof(entry);
    this._syncLockToViewControls();
    this._showOverlay(entry);

    window.dispatchEvent(new CustomEvent('blender:cameraViewChanged', {
      detail: { active: true, camera: entry.group, lockToView: this.lockToView }
    }));
    return true;
  }

  setLockToView(enabled) {
    this.lockToView = Boolean(enabled);
    this._syncLockToViewControls();
    window.dispatchEvent(new CustomEvent('blender:cameraChanged', {
      detail: { camera: this.getActiveCameraObject(), cameras: this.cameras.map(c => c.group), lockToView: this.lockToView }
    }));
    return this.lockToView;
  }

  _syncLockToViewControls() {
    if (this._lockControlsCleanup) {
      this._lockControlsCleanup();
      this._lockControlsCleanup = null;
    }
    const controls = this.engine?.controls;
    if (!controls || !this.lookingThrough) return;
    const entry = this.getCameraEntry(this.lookingThrough);
    if (!entry) return;

    if (!this.lockToView) {
      controls.object = this._savedView?.camera || controls.object;
      controls.enabled = false;
      this.engine?.syncViewportPaneControls?.();
      return;
    }

    // Drive a viewport PerspectiveCamera with OrbitControls and mirror its pose onto the scene Camera group
    const driver = this.engine.perspectiveCamera || this._savedView?.camera || entry.camera;
    const worldPos = new THREE.Vector3();
    const worldQuat = new THREE.Quaternion();
    entry.camera.getWorldPosition(worldPos);
    entry.camera.getWorldQuaternion(worldQuat);
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(worldQuat).normalize();
    const orbitDist = Math.max(1, this._savedView?.target ? worldPos.distanceTo(this._savedView.target) : 6);

    driver.position.copy(worldPos);
    driver.quaternion.copy(worldQuat);
    controls.object = driver;
    controls.target.copy(worldPos).addScaledVector(forward, orbitDist);
    controls.enabled = true;
    controls.update();

    const syncFromDriver = () => {
      if (!this.lookingThrough || !this.lockToView) return;
      const wPos = driver.position.clone();
      const wQuat = driver.quaternion.clone();
      if (entry.group.parent) {
        entry.group.parent.updateWorldMatrix(true, false);
        const invMat = entry.group.parent.matrixWorld.clone().invert();
        const invQuat = entry.group.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
        entry.group.position.copy(wPos.applyMatrix4(invMat));
        entry.group.quaternion.copy(invQuat.multiply(wQuat));
      } else {
        entry.group.position.copy(wPos);
        entry.group.quaternion.copy(wQuat);
      }
      entry.group.updateMatrixWorld(true);
      entry.camera.updateMatrixWorld(true);
      entry.helper?.update?.();
      this.engine?.requestRender?.();
    };
    let beforeState = null;
    const onControlStart = () => {
      if (!this.lookingThrough || !this.lockToView) return;
      beforeState = {
        position: entry.group.position.clone(),
        quaternion: entry.group.quaternion.clone(),
        scale: entry.group.scale.clone()
      };
    };
    const onControlEnd = () => {
      if (!beforeState) return;
      const oldState = beforeState;
      beforeState = null;
      const newState = {
        position: entry.group.position.clone(),
        quaternion: entry.group.quaternion.clone(),
        scale: entry.group.scale.clone()
      };
      const posMoved = oldState.position.distanceToSquared(newState.position) > 1e-10;
      const rotMoved = 1 - Math.abs(oldState.quaternion.dot(newState.quaternion)) > 1e-10;
      const scaleMoved = oldState.scale.distanceToSquared(newState.scale) > 1e-10;
      if ((posMoved || rotMoved || scaleMoved) && this.sceneManager) {
        this.sceneManager.recordExecutedCommand?.(
          new TransformCommand(entry.group, oldState, newState, () => {
            entry.group.updateMatrixWorld(true);
            entry.camera.updateMatrixWorld(true);
            entry.helper?.update?.();
            this.engine?.requestRender?.();
          })
        );
      }
    };
    controls.addEventListener('start', onControlStart);
    controls.addEventListener('change', syncFromDriver);
    controls.addEventListener('end', onControlEnd);
    this._lockControlsCleanup = () => {
      onControlEnd();
      controls.removeEventListener('start', onControlStart);
      controls.removeEventListener('change', syncFromDriver);
      controls.removeEventListener('end', onControlEnd);
      if (this._savedView?.camera) controls.object = this._savedView.camera;
    };
  }

  /**
   * Align active scene camera (creating one if absent) to the current viewport camera (Blender Ctrl+Alt+0).
   */
  alignActiveCameraToView(targetCamera = null) {
    if (!this.engine?.camera) return null;
    let camGroup = this.getCameraEntry(targetCamera)?.group || this.getActiveCameraObject();
    if (!camGroup && this.cameras.length > 0) {
      camGroup = this.cameras[0].group;
      this.setActiveCamera(camGroup);
    }
    if (!camGroup) {
      camGroup = this.createCamera({ name: 'Camera', makeActive: true });
    }
    const entry = this.getCameraEntry(camGroup);
    if (!entry) return null;

    const usingSavedView = Boolean(this.lookingThrough === entry.group && this._savedView?.camera);
    const viewCam = usingSavedView ? this._savedView.camera : this.engine.camera;
    viewCam.updateMatrixWorld(true);

    const oldState = {
      position: entry.group.position.clone(),
      quaternion: entry.group.quaternion.clone(),
      scale: entry.group.scale.clone()
    };

    const worldPos = new THREE.Vector3();
    const worldQuat = new THREE.Quaternion();
    if (usingSavedView && this._savedView.position && this._savedView.quaternion) {
      worldPos.copy(this._savedView.position);
      worldQuat.copy(this._savedView.quaternion);
    } else {
      viewCam.getWorldPosition(worldPos);
      viewCam.getWorldQuaternion(worldQuat);
    }

    if (viewCam.isOrthographicCamera && entry.camera.isPerspectiveCamera) {
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(worldQuat).normalize();
      const orbitTarget = (usingSavedView && this._savedView.target)
        ? this._savedView.target
        : this.engine.controls?.target;
      const savedZoom = (usingSavedView && typeof this._savedView.zoom === 'number')
        ? this._savedView.zoom
        : (viewCam.zoom || 1);
      const halfH = Math.abs(viewCam.top - viewCam.bottom) / (2 * (savedZoom || 1));
      const tanHalf = Math.tan(THREE.MathUtils.degToRad(entry.camera.fov) / 2);
      const eqDist = halfH / Math.max(1e-4, tanHalf);
      if (orbitTarget) {
        worldPos.copy(orbitTarget).addScaledVector(forward, -eqDist);
      }
    }

    if (entry.group.parent) {
      entry.group.parent.updateWorldMatrix(true, false);
      const invMat = entry.group.parent.matrixWorld.clone().invert();
      const invQuat = entry.group.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
      entry.group.position.copy(worldPos.applyMatrix4(invMat));
      entry.group.quaternion.copy(invQuat.multiply(worldQuat));
    } else {
      entry.group.position.copy(worldPos);
      entry.group.quaternion.copy(worldQuat);
    }
    entry.group.updateMatrixWorld(true);
    entry.camera.updateMatrixWorld(true);
    entry.helper?.update?.();

    const newState = {
      position: entry.group.position.clone(),
      quaternion: entry.group.quaternion.clone(),
      scale: entry.group.scale.clone()
    };
    if (this.sceneManager) {
      this.sceneManager.recordExecutedCommand?.(
        new TransformCommand(entry.group, oldState, newState, () => {
          entry.group.updateMatrixWorld(true);
          entry.helper?.update?.();
        })
      );
    }
    window.dispatchEvent(new CustomEvent('blender:cameraChanged', {
      detail: { camera: entry.group, cameras: this.cameras.map(c => c.group) }
    }));
    this.engine.requestRender?.();
    return entry.group;
  }

  exitCameraView() {
    if (!this.lookingThrough) return false;

    if (this._lockControlsCleanup) {
      this._lockControlsCleanup();
      this._lockControlsCleanup = null;
    }

    const entry = this.getCameraEntry(this.lookingThrough);
    if (entry) {
      entry.helper.visible = false;
      this._setCameraPartsVisible(entry, true);
      returnCameraFrame(entry.camera);
    }

    if (this._savedView) {
      const savedCam = this._savedView.camera;
      if (savedCam) {
        if (this._savedView.position) savedCam.position.copy(this._savedView.position);
        if (this._savedView.quaternion) savedCam.quaternion.copy(this._savedView.quaternion);
        if (this._savedView.up) savedCam.up.copy(this._savedView.up);
        if (typeof this._savedView.zoom === 'number') savedCam.zoom = this._savedView.zoom;
        savedCam.updateProjectionMatrix?.();
        savedCam.updateMatrixWorld?.(true);
      }
      this.engine.camera = savedCam;
      window.camera = this.engine.camera;
      this.engine.rasterRenderer?.updateCameraAndScene?.(savedCam, this.engine.scene);
      if (this.engine.controls) {
        this.engine.controls.object = savedCam;
        this.engine.controls.target.copy(this._savedView.target);
        this.engine.controls.enabled = this._savedView.controlsEnabled !== false;
        this.engine.controls.update();
      }
      if (this.engine.transformControls) {
        this.engine.transformControls.camera = savedCam;
      }
    }
    if (this.engine.viewHelper) this.engine.viewHelper.visible = true;

    this.lookingThrough = null;
    this._savedView = null;
    this._syncDof(null);
    this.engine.syncViewportPaneControls?.();
    this._hideOverlay();
    this._syncHelpers(this.sceneManager?.getActiveObject?.());

    window.dispatchEvent(new CustomEvent('blender:cameraViewChanged', {
      detail: { active: false, camera: entry ? entry.group : null }
    }));
    return true;
  }

  _isFrameableRoot(object) {
    if (!object || object === this.activeCamera || object.isCamera || object.userData?.isCameraObject) return false;
    if (object.userData?.isSystemObject || object.userData?.isHelper || object.userData?.isGizmo) return false;
    if (object.userData?.isCameraPart || object.userData?.isLightHelper) return false;
    return Boolean(object.isMesh || object.isInstancedMesh || object.isGroup || object.isObject3D);
  }

  _sensorDimensions(camera) {
    return resolveCameraSensorDimensions(camera);
  }

  onViewportResize() {
    for (const entry of this.cameras) {
      if (entry?.camera) this.applyProjection(entry);
    }
  }

  static computeBokehPassAperture(focalLengthMm = DEFAULT_FOCAL_LENGTH_MM, apertureFstop = 0, focusDistance = 5) {
    const fstop = Number(apertureFstop);
    if (!Number.isFinite(fstop) || fstop <= 0) return 0;
    const fl = clampNumber(focalLengthMm, 8, 300, DEFAULT_FOCAL_LENGTH_MM);
    const focus = clampNumber(focusDistance, 0.1, 10000, 5);
    const physDiameterM = (fl / 1000) / Math.max(0.5, fstop);
    // BokehShader uses linear (focus + viewZ) * aperture without dividing by viewZ,
    // so scale by focus distance to prevent instant saturation at maxblur=0.01.
    return clampNumber((physDiameterM * (fl / 50)) / Math.max(2, focus * 8), 0.00005, 0.01, 0.0005);
  }

  getOptics(entry) {
    const camera = entry?.camera;
    if (!camera) return null;
    const ud = camera.userData || {};
    const dims = this._sensorDimensions(camera);
    const activeSensor = dims.height;
    const focalLengthMm = clampNumber(
      ud.focalLengthMm || CameraManager.fovToFocalLength(camera.fov, activeSensor),
      8,
      300,
      DEFAULT_FOCAL_LENGTH_MM
    );
    return {
      sensorWidthMm: clampNumber(ud.sensorWidthMm, 1, 100, DEFAULT_SENSOR_WIDTH_MM),
      sensorHeightMm: clampNumber(ud.sensorHeightMm, 1, 100, DEFAULT_SENSOR_HEIGHT_MM),
      sensorFit: dims.fit,
      focalLengthMm,
      shiftX: clampNumber(ud.shiftX, -1, 1, 0),
      shiftY: clampNumber(ud.shiftY, -1, 1, 0),
      focusDistance: clampNumber(ud.focusDistance, 0.01, 10000, 5),
      apertureFstop: clampNumber(ud.apertureFstop, 0, 64, 0),
      aperture: clampNumber(ud.aperture, 0, 10, 0),
      dofEnabled: Boolean(ud.dofEnabled),
      frameFillRatio: clampNumber(ud.frameFillRatio, 0.3, 0.95, 0.8),
    };
  }

  applyProjection(entry, entering = false) {
    const camera = entry?.camera;
    if (!camera) return false;
    if (entry.group === camera) {
      // Preserve the source yfov, including lenses outside the native UI range.
      if (camera.isPerspectiveCamera) {
        const aspect = entering || this.engine.camera === camera ? this._aspect() : camera.aspect;
        return applyCameraProjectionForAspect(camera, aspect);
      }
      camera.updateProjectionMatrix();
      return true;
    }
    const ud = camera.userData;
    ud.sensorWidthMm = clampNumber(ud.sensorWidthMm, 1, 100, DEFAULT_SENSOR_WIDTH_MM);
    ud.sensorHeightMm = clampNumber(ud.sensorHeightMm, 1, 100, DEFAULT_SENSOR_HEIGHT_MM);
    ud.sensorFit = ['vertical', 'horizontal', 'auto'].includes(ud.sensorFit) ? ud.sensorFit : 'vertical';
    camera.aspect = this._aspect();
    const dims = this._sensorDimensions(camera);
    const activeSensor = dims.height;
    if (!Number.isFinite(ud.focalLengthMm)) ud.focalLengthMm = CameraManager.fovToFocalLength(camera.fov, activeSensor);
    ud.focalLengthMm = clampNumber(ud.focalLengthMm, 8, 300, DEFAULT_FOCAL_LENGTH_MM);
    camera.fov = CameraManager.focalLengthToFov(ud.focalLengthMm, activeSensor);
    camera.clearViewOffset();
    ud.shiftX = clampNumber(ud.shiftX, -1, 1, 0);
    ud.shiftY = clampNumber(ud.shiftY, -1, 1, 0);
    if (Math.abs(ud.shiftX) > 1e-6 || Math.abs(ud.shiftY) > 1e-6) {
      const fullHeight = 1000;
      const fullWidth = fullHeight * camera.aspect;
      camera.setViewOffset(fullWidth, fullHeight, ud.shiftX * fullWidth, -ud.shiftY * fullHeight, fullWidth, fullHeight);
    }
    camera.updateProjectionMatrix();
    entry.helper?.update?.();
    return true;
  }

  _syncDof(entry = this.getCameraEntry(this.lookingThrough)) {
    const post = this.engine?.rasterRenderer?.postProcessing;
    if (!post) return;
    if (!this.lookingThrough) {
      post.configurePasses({ dof: { enabled: false } });
      return;
    }
    if (!entry?.camera) {
      post.configurePasses({ dof: { enabled: false } });
      return;
    }
    if (entry.group !== this.lookingThrough) return;
    const ud = entry.camera.userData;
    if (ud.dofEnabled && ud.apertureFstop > 0 && (!post.enabled || !post.bokehPass)) {
      this.engine?.setRenderQuality?.('studio');
    }
    const bokehAperture = ud.dofEnabled && ud.apertureFstop > 0
      ? CameraManager.computeBokehPassAperture(ud.focalLengthMm, ud.apertureFstop, ud.focusDistance)
      : 0;
    post.configurePasses({
      dof: {
        enabled: Boolean(ud.dofEnabled && ud.apertureFstop > 0),
        focus: clampNumber(ud.focusDistance, 0.01, 10000, 5),
        aperture: bokehAperture,
      },
    });
  }

  applyOptics(entry, options = {}, emit = true) {
    const camera = entry?.camera;
    if (!camera) return false;
    const ud = camera.userData;
    if (options.sensorWidthMm !== undefined || options.sensorWidth !== undefined) ud.sensorWidthMm = clampNumber(options.sensorWidthMm ?? options.sensorWidth, 1, 100, DEFAULT_SENSOR_WIDTH_MM);
    if (options.sensorHeightMm !== undefined || options.sensorHeight !== undefined) ud.sensorHeightMm = clampNumber(options.sensorHeightMm ?? options.sensorHeight, 1, 100, DEFAULT_SENSOR_HEIGHT_MM);
    if (options.sensorFit !== undefined) ud.sensorFit = ['vertical', 'horizontal', 'auto'].includes(options.sensorFit) ? options.sensorFit : 'vertical';
    if (options.focalLengthMm !== undefined || options.focalLength !== undefined) ud.focalLengthMm = clampNumber(options.focalLengthMm ?? options.focalLength, 8, 300, DEFAULT_FOCAL_LENGTH_MM);
    if (options.fov !== undefined && options.focalLengthMm === undefined && options.focalLength === undefined) {
      camera.fov = clampNumber(options.fov, 1, 150, 50);
      ud.focalLengthMm = null;
    }
    if (options.shiftX !== undefined) ud.shiftX = clampNumber(options.shiftX, -1, 1, 0);
    if (options.shiftY !== undefined) ud.shiftY = clampNumber(options.shiftY, -1, 1, 0);
    if (options.focusDistance !== undefined) ud.focusDistance = clampNumber(options.focusDistance, 0.01, 10000, 5);
    if (options.apertureFstop !== undefined) ud.apertureFstop = clampNumber(options.apertureFstop, 0, 64, 0);
    if (options.dofEnabled !== undefined || options.dof !== undefined) ud.dofEnabled = Boolean(options.dofEnabled ?? options.dof);
    if (options.frameFillRatio !== undefined) ud.frameFillRatio = clampNumber(options.frameFillRatio, 0.3, 0.95, 0.8);
    ud.apertureFstop = clampNumber(ud.apertureFstop, 0, 64, 0);
    this.applyProjection(entry);
    ud.aperture = ud.apertureFstop > 0
      ? clampNumber((ud.focalLengthMm / 1000) / (2 * ud.apertureFstop), 0, 10, 0)
      : 0;
    this._syncDof(entry);
    if (emit) {
      window.dispatchEvent(new CustomEvent('blender:cameraChanged', {
        detail: { camera: entry.group, cameras: this.cameras.map(c => c.group) },
      }));
    }
    return true;
  }

  /**
   * Frames an explicit target, the current selection, or the last valid selection.
   * Ground, sky, camera bodies and helper geometry are never included implicitly.
   */
  frameSelection(entry, targetRoot = null, options = {}) {
    const sm = this.sceneManager;
    if (!entry?.camera?.isPerspectiveCamera || !sm) return false;
    const rawList = Array.isArray(targetRoot) ? targetRoot : (targetRoot ? [targetRoot] : []);
    const hasExplicit = rawList.length > 0;
    let roots = [];
    if (hasExplicit) {
      roots = rawList
        .map((item) => (item?.isObject3D ? item : (item ? sm.resolveObject(item) : null)))
        .filter((object) => this._isFrameableRoot(object));
    } else {
      roots = (sm.getSelectedObjects ? sm.getSelectedObjects() : [sm.getActiveObject()])
        .filter((object) => this._isFrameableRoot(object));
      if (roots.length === 0 && this._isFrameableRoot(this._lastFrameTarget)) roots = [this._lastFrameTarget];
      roots = roots.filter((object) => this._isFrameableRoot(object));
    }
    if (roots.length === 0) return false;

    const box = new THREE.Box3();
    const excludedNames = new Set(['Floor_Grid', 'Procedural_Sky_Dome', 'Studio_Cyclorama_Backdrop']);
    const visit = (object, parentVisible) => {
      const visible = parentVisible && object.visible !== false;
      if (!visible) return;
      const excluded = object.userData?.isSystemObject
        || object.userData?.isHelper
        || object.userData?.isGizmo
        || object.userData?.isCameraPart
        || object.userData?.isLightHelper
        || object.userData?.isEnvironment
        || excludedNames.has(object.name);
      if (!excluded && (object.isMesh || object.isInstancedMesh || object.isSkinnedMesh)) {
        if (object.isInstancedMesh || object.isSkinnedMesh) {
          box.expandByObject(object);
        } else {
          object.geometry.computeBoundingBox();
          if (object.geometry.boundingBox) {
            box.union(object.geometry.boundingBox.clone().applyMatrix4(object.matrixWorld));
          }
        }
      }
      for (const child of object.children || []) visit(child, visible);
    };
    for (const root of roots) {
      root.updateWorldMatrix(true, true);
      visit(root, true);
    }
    if (box.isEmpty()) return false;
    const oldState = {
      position: entry.group.position.clone(),
      quaternion: entry.group.quaternion.clone(),
      scale: entry.group.scale.clone()
    };

    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    box.getCenter(center);
    box.getSize(size);
    entry.group.updateMatrixWorld(true);
    const cam = entry.camera;
    const forward = cam.getWorldDirection(new THREE.Vector3());
    if (forward.lengthSq() < 0.001) forward.set(0, 0, -1);
    else forward.normalize();
    const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0));
    if (right.lengthSq() < 1e-6) right.set(1, 0, 0);
    else right.normalize();
    const up = new THREE.Vector3().crossVectors(right, forward).normalize();
    const vfov = THREE.MathUtils.degToRad(cam.fov);
    const tanV = Math.tan(vfov / 2);
    const tanH = tanV * cam.aspect;
    const fillRatio = clampNumber(options.fillRatio ?? cam.userData.frameFillRatio, 0.3, 0.95, 0.8);
    const padding = clampNumber(options.padding, 1, 2, 1);
    const shiftX = clampNumber(cam.userData.shiftX, -1, 1, 0);
    const shiftY = clampNumber(cam.userData.shiftY, -1, 1, 0);
    const half = size.clone().multiplyScalar(0.5);
    let distance = 0;
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const offset = new THREE.Vector3(half.x * sx, half.y * sy, half.z * sz);
          const depthOffset = offset.dot(forward);
          const dx = offset.dot(right);
          const dy = offset.dot(up);
          const effX = Math.abs(dx - 2 * shiftX * depthOffset * tanH);
          const effY = Math.abs(dy - 2 * shiftY * depthOffset * tanV);
          distance = Math.max(
            distance,
            -depthOffset + 0.01,
            effX / (fillRatio * tanH) - depthOffset,
            effY / (fillRatio * tanV) - depthOffset
          );
        }
      }
    }
    distance = Math.max(0.01, distance) * padding;
    cam.userData.frameFillRatio = fillRatio;

    const aimCenter = center.clone()
      .addScaledVector(right, -shiftX * 2 * distance * tanH)
      .addScaledVector(up, -shiftY * 2 * distance * tanV);
    const targetWorldPos = aimCenter.clone().addScaledVector(forward, -distance);
    const basisMat = new THREE.Matrix4().makeBasis(right, up, forward.clone().negate());
    const targetWorldQuat = new THREE.Quaternion().setFromRotationMatrix(basisMat);

    if (entry.group.parent) {
      entry.group.parent.updateWorldMatrix(true, false);
      const invMat = entry.group.parent.matrixWorld.clone().invert();
      const invQuat = entry.group.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
      entry.group.position.copy(targetWorldPos.clone().applyMatrix4(invMat));
      entry.group.quaternion.copy(invQuat.multiply(targetWorldQuat));
    } else {
      entry.group.position.copy(targetWorldPos);
      entry.group.quaternion.copy(targetWorldQuat);
    }
    entry.group.updateMatrixWorld(true);
    entry.camera.updateMatrixWorld(true);
    entry.helper?.update?.();

    if (options.recordHistory !== false && this.sceneManager) {
      const newState = {
        position: entry.group.position.clone(),
        quaternion: entry.group.quaternion.clone(),
        scale: entry.group.scale.clone()
      };
      this.sceneManager.recordExecutedCommand?.(
        new TransformCommand(entry.group, oldState, newState, () => {
          entry.group.updateMatrixWorld(true);
          entry.camera.updateMatrixWorld(true);
          entry.helper?.update?.();
          this.engine?.requestRender?.();
        })
      );
    }
    window.dispatchEvent(new CustomEvent('blender:cameraChanged', {
      detail: { camera: entry.group, cameras: this.cameras.map(c => c.group) }
    }));
    return true;
  }

  updateAllAspects() {
    const aspect = this._aspect();
    for (const entry of this.cameras) {
      const { camera } = entry;
      if (entry.group !== camera && Math.abs(camera.aspect - aspect) > 0.001) {
        camera.aspect = aspect;
        this.applyProjection(entry);
        if (this.lookingThrough && this.lookingThrough === entry.group) {
          camera.updateMatrixWorld(true);
        }
      }
    }
  }

  applyLens(entry, focalLengthMm) {
    return this.applyOptics(entry, { focalLengthMm });
  }

  static focalLengthToFov(focalLengthMm, sensorHeightMm = DEFAULT_SENSOR_HEIGHT_MM) {
    return THREE.MathUtils.radToDeg(2 * Math.atan(sensorHeightMm / (2 * Math.max(1, focalLengthMm))));
  }

  static fovToFocalLength(fovDeg, sensorHeightMm = DEFAULT_SENSOR_HEIGHT_MM) {
    return sensorHeightMm / (2 * Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2));
  }

  _syncHelpers(active) {
    const activeEntry = this.getCameraEntry(active);
    for (const entry of this.cameras) {
      if (!entry.group.parent) continue;
      entry.helper.visible = entry === activeEntry;
      if (entry.helper.visible) entry.helper.update();
    }
    if (this.lookingThrough) {
      const entry = this.getCameraEntry(this.lookingThrough);
      if (entry) entry.helper.visible = false;
    }
  }

  _refreshHelperGeometry() {
    for (const entry of this.cameras) {
      if (!entry.group.parent || !entry.helper) continue;
      entry.camera.updateMatrixWorld(true);
      entry.helper.update();
    }
  }

  // Object3D.lookAt() aims the +Z axis at the target, but a camera child looks
  // along -Z, so the group must be spun 180° or the sensor faces backwards.
  _orientGroupTowards(group, target) {
    group.lookAt(target);
    group.rotateY(Math.PI);
    group.updateMatrixWorld(true);
  }

  // Align to View places the lens mesh directly in front of the viewport.
  // Exclude only coincident rigs for this draw. Orbiting restores them.
  overlappingHelpers(view) {
    if (!this.cameras.length) return;
    const eye = view.getWorldPosition(this._eye ??= new THREE.Vector3());
    const point = this._rigPoint ??= new THREE.Vector3();
    let overlays;
    for (const { group, camera, helper } of this.cameras) {
      if (!group.parent || camera.getWorldPosition(point).distanceToSquared(eye) > 1e-8) continue;
      overlays ??= [];
      if (helper) overlays.push(helper);
      for (const child of group.children) if (child.userData.isCameraPart) overlays.push(child);
    }
    return overlays;
  }

  _setCameraPartsVisible(entry, visible) {
    if (!entry?.group || entry.group === entry.camera) return;
    entry.group.children.forEach((child) => {
      if (child.isMesh) child.visible = visible;
    });
  }

  _adoptTree(root) {
    root?.traverse?.(node => {
      if (node.userData?.isHelper || node.userData?.isSystemObject) return;
      if (node.userData?.isCameraObject ||
        ((node.isPerspectiveCamera || node.isOrthographicCamera) && !node.parent?.userData?.isCameraObject)) {
        this._adoptCameraObject(node);
      }
    });
  }

  _adoptCameraObject(object) {
    if (!object) return null;
    const existing = this.cameras.find(e => e.group === object);
    if (existing) return existing;

    const camera = object.isCamera ? object : object.children.find(c => c.isCamera);
    if (!camera) return null;

    // Imported cameras are actual editable nodes. Their children may be
    // authored meshes or other cameras, not disposable viewport helpers.
    if (object !== camera) {
      camera.userData.selectable = false;
      for (const child of object.children) {
        if (child.isMesh) {
          child.userData.selectable = false;
          child.userData.isCameraPart = true;
          child.userData.isHelper = true;
        }
      }
    }

    const helper = new THREE.CameraHelper(camera);
    helper.name = `${object.name || 'Camera'}.Frustum`;
    helper.userData.isHelper = true;
    helper.userData.isSystemObject = true;
    helper.userData.cameraOwner = object;
    helper.visible = false;
    this.engine.scene.add(helper);

    const entry = { group: object, camera, helper };
    this.cameras.push(entry);
    if (camera.view?.enabled && camera.view.fullWidth > 0 && camera.view.fullHeight > 0) {
      camera.userData.shiftX = clampNumber(camera.view.offsetX / camera.view.fullWidth, -1, 1, 0);
      camera.userData.shiftY = clampNumber(-camera.view.offsetY / camera.view.fullHeight, -1, 1, 0);
    }
    if (object !== camera) {
      this.applyOptics(entry, {}, false);
      object.userData.cameraHelper = helper;
    }
    if (!this.activeCamera) {
      this.activeCamera = object;
      this._syncDof(entry);
    }
    return entry;
  }

  _onObjectRemoved(object) {
    if (this._lastFrameTarget === object) this._lastFrameTarget = null;
    const removed = this.cameras.filter(({group,camera}) => {
      for (let node=camera; node; node=node.parent) if (node === object) return true;
      return object === group;
    });
    if (!removed.length) return;
    if (removed.some(e => e.group === this.lookingThrough)) this.exitCameraView();
    for (const {helper,group,camera} of removed) {
      returnCameraFrame(camera);
      helper.removeFromParent();
      helper.dispose?.();
      if (group.userData.cameraHelper === helper) delete group.userData.cameraHelper;
    }
    this.cameras = this.cameras.filter(e => !removed.includes(e));
    if (removed.some(e => e.group === this.activeCamera)) this.activeCamera = this.cameras[0]?.group || null;
    this._syncDof(this.getCameraEntry(this.lookingThrough));

    window.dispatchEvent(new CustomEvent('blender:cameraChanged', {
      detail: { camera: this.activeCamera, cameras: this.cameras.map(c => c.group) }
    }));
  }

  _onSceneCleared() {
    if (this.lookingThrough) this.exitCameraView();
    for (const entry of this.cameras) {
      returnCameraFrame(entry.camera);
      if (entry.helper.parent) entry.helper.parent.remove(entry.helper);
      entry.helper.dispose?.();
    }
    this.cameras.length = 0;
    this.activeCamera = null;
    this._lastFrameTarget = null;
    this._syncDof(null);
  }

  _showOverlay(entry) {
    const host = this.engine.domElement?.parentElement;
    if (!host) return;
    this._hideOverlay();
    const overlay = document.createElement('div');
    overlay.className = 'camera-view-overlay';
    const labelEl = document.createElement('div');
    labelEl.className = 'camera-view-label';
    const dot = document.createElement('span');
    dot.className = 'camera-view-dot';
    const hint = document.createElement('span');
    hint.className = 'camera-view-hint';
    hint.textContent = '0 / Numpad 0 / Esc to exit';
    labelEl.append(
      dot,
      document.createTextNode(` Camera View — ${String(entry?.group?.name ?? 'Camera')} `),
      hint
    );
    overlay.appendChild(labelEl);
    host.appendChild(overlay);
    this._overlay = overlay;

    const nameEl = document.getElementById('vp-camera-name');
    if (nameEl) nameEl.textContent = entry.group.name;
  }

  _hideOverlay() {
    if (this._overlay && this._overlay.parentElement) {
      this._overlay.parentElement.removeChild(this._overlay);
    }
    this._overlay = null;

    if (!this.lookingThrough) this.engine.updateViewportCameraLabel?.();
  }
}

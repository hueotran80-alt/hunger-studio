/**
 * @file light-helper.js
 * @description Blender-style light gizmos. Every visible light gets a compact,
 * non-selectable symbolic viewport helper. Selection adds a halo without
 * touching the physical light. Influence analysis is opt-in and selected-only.
 * Helpers are system objects, so clean renders and exporters exclude them.
 */

import * as THREE from 'three';

const boundManagers = new WeakSet();
const lightProxyMap = new WeakMap();
const lightManagerMap = new WeakMap();
const _targetWorld = new THREE.Vector3();
const _forwardVec = new THREE.Vector3();
const _lightWorldPos = new THREE.Vector3();
const _lightWorldQuat = new THREE.Quaternion();
const _parentWorldQuat = new THREE.Quaternion();
const _cameraWorldQuat = new THREE.Quaternion();
const DEFAULT_MAX_SHADOW_LIGHTS = 4;

function markHelper(node, extraData = {}) {
  node.userData = {
    ...(node.userData || {}),
    isHelper: true,
    isSystemObject: true,
    selectable: false,
    ...extraData,
  };
  node.castShadow = false;
  node.receiveShadow = false;
  if (node.userData.billboard) node.onBeforeRender = faceCamera;
  // Helper children must not become raycast hits when their parent light is selectable.
  node.raycast = () => {};
  return node;
}

function lineMaterial(color, opacity = 0.9) {
  return new THREE.LineBasicMaterial({
    color,
    transparent: true,
    opacity,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

function faceCamera(renderer, scene, camera) {
  if (!this.parent || !camera) return;
  this.parent.updateWorldMatrix(true, false);
  this.parent.getWorldQuaternion(_parentWorldQuat);
  camera.getWorldQuaternion(_cameraWorldQuat);
  this.quaternion.copy(_parentWorldQuat).invert().multiply(_cameraWorldQuat);
}

function makeBillboard(node) {
  node.userData.billboard = true;
  node.onBeforeRender = faceCamera;
  return node;
}

function addCircle(parent, radius, material, segments = 32) {
  const points = [];
  for (let i = 0; i < segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    points.push(new THREE.Vector3(Math.cos(a) * radius, Math.sin(a) * radius, 0));
  }
  points.push(points[0]);
  const circle = markHelper(new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), material));
  parent.add(circle);
  return circle;
}

function addSegment(parent, from, to, material) {
  const geometry = new THREE.BufferGeometry().setFromPoints([from, to]);
  const segment = markHelper(new THREE.Line(geometry, material));
  parent.add(segment);
  return segment;
}

function buildPointGizmo(group, material) {
  // Blender's point-light symbol is a small screen-facing circle, not a sphere.
  makeBillboard(addCircle(group, 0.3, material, 32));
}

function buildSunGizmo(group, material) {
  addCircle(group, 0.24, material, 28);
  for (const [x, y] of [[0, 0], [-0.18, -0.18], [0.18, -0.18], [-0.18, 0.18], [0.18, 0.18]]) {
    addSegment(
      group,
      new THREE.Vector3(x, y, 0.3),
      new THREE.Vector3(x, y, 0.62),
      material
    );
  }
}

function buildSpotGizmo(group, material, angle = Math.PI / 6) {
  const height = 1.25;
  const safeAngle = Math.max(0.05, Math.min(angle, Math.PI / 2.2));
  // Monotonic angle cue with a hard compact-size budget.
  const radius = 0.08 + 0.54 * (Math.tan(safeAngle) / Math.tan(Math.PI / 2.2));
  const cone = new THREE.ConeGeometry(radius, height, 18, 1, true);
  cone.translate(0, -height / 2, 0);
  const mesh = markHelper(new THREE.LineSegments(new THREE.WireframeGeometry(cone), material));
  mesh.rotation.x = Math.PI / 2; // Cone points along the light's local -Z axis.
  mesh.userData.gizmoRadius = radius;
  mesh.userData.gizmoHeight = height;
  group.add(mesh);
  addCircle(group, 0.13, material, 20);
}

function buildAreaGizmo(group, material, width = 2, height = 2) {
  const w = Math.max(0.05, Number(width) || 2);
  const h = Math.max(0.05, Number(height) || 2);
  const scale = 0.72 / Math.max(w, h);
  const hw = w * scale * 0.5;
  const hh = h * scale * 0.5;
  const pts = [
    new THREE.Vector3(-hw, -hh, 0),
    new THREE.Vector3(hw, -hh, 0),
    new THREE.Vector3(hw, hh, 0),
    new THREE.Vector3(-hw, hh, 0),
  ];
  const rectangle = markHelper(new THREE.Line(new THREE.BufferGeometry().setFromPoints([...pts, pts[0]]), material));
  rectangle.userData.gizmoWidth = w * scale;
  rectangle.userData.gizmoHeight = h * scale;
  group.add(rectangle);
}

function buildAmbientGizmo(group, material) {
  const wire = new THREE.WireframeGeometry(new THREE.SphereGeometry(0.18, 8, 5));
  group.add(markHelper(new THREE.LineSegments(wire, material)));
  for (const dir of [
    new THREE.Vector3(1, 0, 0), new THREE.Vector3(-1, 0, 0),
    new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, -1, 0),
    new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, -1)
  ]) {
    addSegment(group, dir.clone().multiplyScalar(0.24), dir.clone().multiplyScalar(0.42), material);
  }
}

function populateLightHelperGroup(light, group) {
  const color = light.color && light.color.isColor ? light.color.getHex() : 0xffffff;
  const material = lineMaterial(color, 0.76);

  if (light.isPointLight) {
    group.userData.gizmoType = 'point';
    buildPointGizmo(group, material);
  } else if (light.isDirectionalLight) {
    group.userData.gizmoType = 'sun';
    buildSunGizmo(group, material);
  } else if (light.isSpotLight) {
    group.userData.gizmoType = 'spot';
    buildSpotGizmo(group, material, light.angle);
  } else if (light.isRectAreaLight) {
    group.userData.gizmoType = 'area';
    buildAreaGizmo(group, material, light.width, light.height);
  } else {
    group.userData.gizmoType = 'ambient';
    buildAmbientGizmo(group, material);
  }

  group.traverse((node) => {
    if (node !== group) {
      markHelper(node);
      node.userData.isLightGizmoLine = true;
    }
  });
}

function buildSelectionHalo(group) {
  const radius = group.userData.gizmoType === 'area' ? 0.5 : 0.43;
  const material = lineMaterial(0xffd166, 1);
  const halo = makeBillboard(addCircle(group, radius, material, 40));
  halo.name = 'SelectedLightHalo';
  halo.userData.isLightSelectionHalo = true;
  halo.renderOrder = 1001;
  halo.visible = false;
  return halo;
}

function gizmoSignature(light) {
  return [
    light.type,
    light.color?.getHex?.() || 0,
    Number(light.angle) || 0,
    Number(light.width) || 0,
    Number(light.height) || 0,
  ].join(':');
}

function influenceSignature(light) {
  return [
    Number(light.distance) || 0,
    Number(light.angle) || 0,
    Number(light.width) || 0,
    Number(light.height) || 0,
  ].join(':');
}

function getLightHelper(light) {
  const cached = light?.userData?.lightHelper;
  if (cached && cached.parent === light) return cached;
  return light?.children?.find((child) => child.userData?.isLightHelper) || null;
}

function getInfluenceOverlay(light) {
  const cached = light?.userData?.influenceOverlay;
  if (cached && cached.parent === light) return cached;
  return light?.children?.find((child) => child.userData?.isInfluenceOverlay) || null;
}

function isLightVisible(light, sceneManager = null) {
  if (!light || light.visible === false || light.userData?.visible === false) return false;
  if (typeof sceneManager?._isNodeEffectivelyVisible === 'function') {
    return sceneManager._isNodeEffectivelyVisible(light);
  }
  let parent = light.parent;
  while (parent) {
    if (parent.visible === false || parent.userData?.visible === false) return false;
    parent = parent.parent;
  }
  return true;
}

function areLightOverlaysEnabled(light, sceneManager = null) {
  const sources = [sceneManager, sceneManager?.engine, sceneManager?.viewport];
  for (const source of sources) {
    if (!source) continue;
    if (
      source.lightOverlaysEnabled === false
      || source.showLightHelpers === false
      || source.showLightGizmos === false
      || source.showHelpers === false
      || source.showOverlays === false
      || source.overlays === false
      || source.overlays?.enabled === false
    ) return false;
  }
  return light?.userData?.lightOverlaysEnabled !== false
    && light?.userData?.showLightHelper !== false
    && light?.userData?.showLightGizmo !== false;
}

function updateLightHelperState(light, selected = false, sceneManager = lightManagerMap.get(light) || null) {
  const visible = isLightVisible(light, sceneManager) && areLightOverlaysEnabled(light, sceneManager);
  const helper = getLightHelper(light);
  if (helper) {
    helper.visible = visible;
    helper.userData.selected = Boolean(selected);
    const halo = helper.children.find((child) => child.userData?.isLightSelectionHalo);
    if (halo) halo.visible = visible && Boolean(selected);
    helper.traverse((node) => {
      if (!node.userData?.isLightGizmoLine || !node.material) return;
      node.material.opacity = selected ? 1 : 0.76;
    });
  }
  light.userData.lightHelperSelected = Boolean(selected);

  // The legacy pick proxy remains available to callers but is not drawn: the
  // compact type symbol is the viewport representation.
  const proxy = getLightProxy(light);
  if (proxy) proxy.visible = false;

  const overlay = getInfluenceOverlay(light);
  if (overlay) {
    overlay.visible = visible && Boolean(selected) && Boolean(light.userData?.showInfluence);
  }
  return visible;
}

function clearGroupChildren(group) {
  if (!group) return;
  for (const child of [...group.children]) {
    group.remove(child);
    disposeGroupResources(child);
  }
}

function rebuildLightHelper(light, helper) {
  clearGroupChildren(helper);
  populateLightHelperGroup(light, helper);
  buildSelectionHalo(helper);
  helper.userData.geometrySignature = gizmoSignature(light);
  helper.traverse((node) => markHelper(node));
}

function buildInfluenceOverlay(light, group) {
  const color = light.color && light.color.isColor ? light.color.getHex() : 0xffe484;
  const material = lineMaterial(color, 0.45);
  group.userData.influenceRadius = 0;
  group.userData.influenceLength = 0;
  group.userData.influenceAngle = 0;
  if (light.isPointLight) {
    const radius = Math.max(0.5, Number(light.distance) || 4);
    group.userData.influenceRadius = radius;
    group.add(new THREE.LineSegments(new THREE.WireframeGeometry(new THREE.SphereGeometry(radius, 18, 12)), material));
    if (!light.distance) {
      for (const r of [1, 2, 4]) {
        const ring = new THREE.LineSegments(new THREE.WireframeGeometry(new THREE.SphereGeometry(r, 12, 8)), material);
        ring.userData.decayReference = true;
        group.add(ring);
      }
    }
  } else if (light.isSpotLight) {
    const length = Math.max(0.5, Number(light.distance) || 6);
    const angle = Math.max(0.05, Math.min(light.angle || Math.PI / 6, Math.PI / 2.2));
    const radius = Math.tan(angle) * length;
    group.userData.influenceRadius = radius;
    group.userData.influenceLength = length;
    group.userData.influenceAngle = angle;
    const cone = new THREE.ConeGeometry(radius, length, 20, 1, true);
    cone.translate(0, -length / 2, 0);
    const mesh = new THREE.LineSegments(new THREE.WireframeGeometry(cone), material);
    mesh.rotation.x = Math.PI / 2;
    group.add(mesh);
  } else if (light.isRectAreaLight) {
    const hw = Math.max(0.05, Number(light.width) || 2) * 0.5;
    const hh = Math.max(0.05, Number(light.height) || 2) * 0.5;
    const pts = [
      new THREE.Vector3(-hw, -hh, 0), new THREE.Vector3(hw, -hh, 0),
      new THREE.Vector3(hw, hh, 0), new THREE.Vector3(-hw, hh, 0),
    ];
    group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([...pts, pts[0]]), material));
    for (const d of [1, 2, 4]) {
      addSegment(group, new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -d), material);
      addSegment(group, new THREE.Vector3(-hw, -hh, -d), new THREE.Vector3(hw, hh, -d), material);
      addSegment(group, new THREE.Vector3(hw, -hh, -d), new THREE.Vector3(-hw, hh, -d), material);
    }
    group.userData.influenceLength = 4;
  } else if (light.isDirectionalLight) {
    for (const [x, y] of [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5], [0, 0]]) {
      addSegment(group, new THREE.Vector3(x, y, 0), new THREE.Vector3(x, y, -6), material);
    }
    group.userData.influenceLength = 6;
  }
  group.traverse((node) => markHelper(node));
}

export function ensureInfluenceOverlay(light) {
  if (!light?.isLight || light.isAmbientLight || light.isHemisphereLight) return null;
  const cached = getInfluenceOverlay(light);
  if (cached) {
    cached.traverse((node) => markHelper(node));
    updateLightHelperState(light, light.userData?.lightHelperSelected === true);
    return cached;
  }
  const group = markHelper(new THREE.Group(), { isInfluenceOverlay: true });
  group.name = `${light.name || light.type}.Influence`;
  group.renderOrder = 997;
  group.visible = false;
  buildInfluenceOverlay(light, group);
  group.userData.influenceSignature = influenceSignature(light);
  light.add(group);
  light.userData.influenceOverlay = group;
  updateLightHelperState(light, light.userData?.lightHelperSelected === true);
  return group;
}

export function setLightInfluence(light, enabled) {
  if (!light?.isLight) return false;
  light.userData.showInfluence = Boolean(enabled);
  ensureInfluenceOverlay(light);
  updateLightHelperState(light, light.userData?.lightHelperSelected === true);
  return Boolean(enabled);
}

export function getLightInfluenceInfo(light) {
  if (!light?.isLight) return null;
  const overlay = ensureInfluenceOverlay(light);
  return {
    range: overlay?.userData?.influenceRadius || 0,
    length: overlay?.userData?.influenceLength || 0,
    angle: overlay?.userData?.influenceAngle || 0,
    intensity: Number(light.intensity) || 0,
    illuminanceAt1m: Number(light.intensity) || 0,
    decay: Number(light.decay ?? 2),
    hasCutoff: Boolean(light.distance),
  };
}

function disposeGroupResources(group) {
  group?.traverse?.((node) => {
    node.geometry?.dispose?.();
    if (Array.isArray(node.material)) node.material.forEach((m) => m?.dispose?.());
    else node.material?.dispose?.();
  });
}

export function getLightProxy(light) {
  if (!light) return null;
  const mapped = lightProxyMap.get(light);
  if (mapped && mapped.parent === light) return mapped;
  return light.children?.find((child) => child.userData?.isLightProxy) || null;
}

export function ensureLightProxy(light) {
  if (!light || !light.isLight || light.isAmbientLight || light.isHemisphereLight) return null;
  const cached = lightProxyMap.get(light);
  if (cached && cached.parent === light) {
    markHelper(cached, { isLightProxy: true });
    cached.visible = false;
    return cached;
  }
  const existing = light.children.find((child) => child.userData?.isLightProxy);
  if (existing) {
    markHelper(existing, { isLightProxy: true });
    existing.visible = false;
    lightProxyMap.set(light, existing);
    return existing;
  }

  const color = light.color && light.color.isColor ? light.color.getHex() : 0xffe484;
  const bulbMat = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity: 0.72,
    depthTest: true
  });
  const bulbGeo = light.isRectAreaLight
    ? new THREE.PlaneGeometry(0.28, 0.22)
    : new THREE.OctahedronGeometry(0.16, 0);
  if (light.isRectAreaLight) {
    bulbMat.side = THREE.DoubleSide;
  }
  const proxy = markHelper(new THREE.Mesh(bulbGeo, bulbMat), { isLightProxy: true });
  proxy.name = `${light.name || light.type}.PickProxy`;
  proxy.renderOrder = 998;
  proxy.visible = false;
  light.add(proxy);
  lightProxyMap.set(light, proxy);
  return proxy;
}

export function ensureLightHelper(light) {
  if (!light || !light.isLight) return null;
  ensureLightProxy(light);
  let helper = getLightHelper(light);
  if (!helper) {
    helper = markHelper(new THREE.Group(), { isLightHelper: true });
    helper.name = `${light.name || light.type}.Gizmo`;
    helper.renderOrder = 999;
    rebuildLightHelper(light, helper);
    light.add(helper);
    light.userData.lightHelper = helper;
  } else {
    // Duplicated lights keep a cloned gizmo child while userData can still
    // point at the original gizmo. Adopt the clone and restore helper metadata.
    light.userData.lightHelper = helper;
    helper.traverse((node) => markHelper(node));
    if (helper.userData.geometrySignature !== gizmoSignature(light)) {
      rebuildLightHelper(light, helper);
    }
  }
  updateLightHelperState(light, light.userData?.lightHelperSelected === true);
  return helper;
}

function refreshInfluenceOverlay(light) {
  let overlay = getInfluenceOverlay(light);
  if (!overlay && light.userData?.showInfluence) overlay = ensureInfluenceOverlay(light);
  if (!overlay) return null;
  clearGroupChildren(overlay);
  buildInfluenceOverlay(light, overlay);
  overlay.userData.influenceSignature = influenceSignature(light);
  updateLightHelperState(light, light.userData?.lightHelperSelected === true);
  return overlay;
}

export function refreshLightHelper(light) {
  if (!light || !light.isLight) return null;
  const helper = ensureLightHelper(light);
  if (helper) rebuildLightHelper(light, helper);
  refreshInfluenceOverlay(light);
  const proxy = getLightProxy(light);
  if (proxy?.material?.color && light.color?.isColor) {
    proxy.material.color.copy(light.color);
  }
  updateLightHelperState(light, light.userData?.lightHelperSelected === true);
  return helper;
}

export function syncLightDirection(light) {
  if (!light || (!light.isDirectionalLight && !light.isSpotLight) || !light.target) return false;
  markHelper(light.target);
  if (light.userData?.useExplicitTarget === true) return false;

  // Ensure light.target is attached in scene graph so Three.js updates its matrixWorld
  if (!light.target.parent && light.parent) {
    light.parent.add(light.target);
    markHelper(light.target);
  }

  light.updateWorldMatrix(true, false);
  light.getWorldPosition(_lightWorldPos);
  light.getWorldQuaternion(_lightWorldQuat);
  _forwardVec.set(0, 0, -1).applyQuaternion(_lightWorldQuat).normalize();

  const worldTarget = _lightWorldPos.clone().addScaledVector(_forwardVec, 10);
  if (light.target.parent) {
    light.target.parent.updateWorldMatrix(true, false);
    light.target.parent.worldToLocal(worldTarget);
  }
  light.target.position.copy(worldTarget);
  light.target.updateMatrixWorld(true);
  return true;
}

export function enforceShadowBudget(sceneOrManager, activeObject = null, maxShadows = DEFAULT_MAX_SHADOW_LIGHTS) {
  const limit = Math.max(0, Math.floor(Number(maxShadows) || DEFAULT_MAX_SHADOW_LIGHTS));
  const lights = [];
  if (sceneOrManager?.objects instanceof Map) {
    for (const obj of sceneOrManager.objects.values()) {
      if (obj?.isLight) lights.push(obj);
    }
  }
  const sceneRoot = sceneOrManager?.scene || sceneOrManager?.rootContainer?.parent || sceneOrManager?.rootContainer || sceneOrManager;
  if (sceneRoot && typeof sceneRoot.traverse === 'function') {
    const seen = new Set(lights);
    sceneRoot.traverse((obj) => {
      if (obj?.isLight && !seen.has(obj)) {
        seen.add(obj);
        lights.push(obj);
      }
    });
  }

  const shadowLights = [];
  const inactive = sceneOrManager?.inactiveLightRig?.();
  for (const light of lights) {
    if (!light.isDirectionalLight && !light.isSpotLight && !light.isPointLight) continue;
    if (inactive && light.parent === inactive) continue;
    if (light.userData._shadowDesired === undefined) {
      light.userData._shadowDesired = Boolean(light.castShadow);
    } else if (light.castShadow) {
      light.userData._shadowDesired = true;
      light.userData._shadowSuppressedByBudget = false;
    } else if (!light.userData._shadowSuppressedByBudget) {
      light.userData._shadowDesired = false;
    }
    if (light.userData._shadowDesired && light.visible !== false) {
      shadowLights.push(light);
    }
  }

  shadowLights.sort((a, b) => {
    const aActive = a === activeObject ? 1 : 0;
    const bActive = b === activeObject ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    const typeScore = (l) => (l.isDirectionalLight ? 3 : (l.isSpotLight ? 2 : 1));
    const td = typeScore(b) - typeScore(a);
    if (td !== 0) return td;
    return (Number(b.intensity) || 0) - (Number(a.intensity) || 0);
  });

  const enabled = [];
  shadowLights.forEach((light, index) => {
    const keep = index < limit;
    light.castShadow = keep;
    light.userData._shadowSuppressedByBudget = !keep;
    if (keep) {
      enabled.push(light);
      if (light.shadow?.mapSize) {
        const maxMap = light.isDirectionalLight ? 4096 : 2048;
        const prevW = light.shadow.mapSize.width;
        const prevH = light.shadow.mapSize.height;
        const nextW = Math.min(maxMap, Math.max(256, prevW || 1024));
        const nextH = Math.min(maxMap, Math.max(256, prevH || 1024));
        if (nextW !== prevW || nextH !== prevH) {
          light.shadow.mapSize.width = nextW;
          light.shadow.mapSize.height = nextH;
          if (light.shadow.map) {
            light.shadow.map.dispose?.();
            light.shadow.map = null;
          }
          light.shadow.needsUpdate = true;
        }
      }
    }
  });
  return { enabledCount: enabled.length, suppressedCount: Math.max(0, shadowLights.length - enabled.length), limit };
}

function syncLightHelpers(sceneManager) {
  const active = sceneManager.getActiveObject ? sceneManager.getActiveObject() : null;
  for (const object of sceneManager.objects.values()) {
    if (!object.isLight) continue;
    lightManagerMap.set(object, sceneManager);
    const helper = ensureLightHelper(object);
    if (!helper) continue;
    if (object.userData?.rotationDriven) {
      syncLightDirection(object);
    }
    const proxy = getLightProxy(object);
    if (proxy?.material?.color && object.color?.isColor) {
      proxy.material.color.copy(object.color);
    }

    let influence = getInfluenceOverlay(object);
    if (object.userData?.showInfluence && !influence) {
      influence = ensureInfluenceOverlay(object);
    }
    if (influence && influence.userData.influenceSignature !== influenceSignature(object)) {
      refreshInfluenceOverlay(object);
      influence = getInfluenceOverlay(object);
    }

    const visible = updateLightHelperState(object, object === active, sceneManager);
    if ((object.isDirectionalLight || object.isSpotLight) && object.target) {
      markHelper(object.target);
    }
    if (visible && (object.isDirectionalLight || object.isSpotLight) && object.target) {
      object.target.updateWorldMatrix(true, false);
      object.target.getWorldPosition(_targetWorld);
      // Object3D.lookAt aims +Z; light gizmos are modeled along local -Z.
      helper.lookAt(_targetWorld);
      helper.rotateY(Math.PI);
      if (influence?.visible) {
        influence.lookAt(_targetWorld);
        influence.rotateY(Math.PI);
      }
    }
  }
}

export function bindLightHelpers(sceneManager) {
  if (!sceneManager || typeof sceneManager.on !== 'function' || boundManagers.has(sceneManager)) return;
  boundManagers.add(sceneManager);

  const sync = () => syncLightHelpers(sceneManager);
  const onObjectEvent = ({ object } = {}, isRemoval = false) => {
    let touchedLight = false;
    if (object) {
      if (typeof object.traverse === 'function') {
        object.traverse((child) => {
          if (child?.isLight) {
            touchedLight = true;
            if (!isRemoval) ensureLightHelper(child);
          }
        });
      } else if (object.isLight) {
        touchedLight = true;
        if (!isRemoval) ensureLightHelper(object);
      }
    }
    if (touchedLight) {
      enforceShadowBudget(sceneManager, sceneManager.getActiveObject?.());
    }
    sync();
  };
  const onTransform = (objOrEvent) => {
    const obj = objOrEvent?.detail?.object || objOrEvent;
    if (!obj?.isLight) return;
    if (obj.isDirectionalLight || obj.isSpotLight) {
      obj.userData.useExplicitTarget = false;
      obj.userData.rotationDriven = true;
      syncLightDirection(obj);
    }
    sync();
  };

  sceneManager.on('selectionChanged', sync);
  sceneManager.on('historyChanged', sync);
  sceneManager.on('transformChanged', onTransform);
  sceneManager.on('objectAdded', (e) => onObjectEvent(e, false));
  sceneManager.on('objectRemoved', (e) => onObjectEvent(e, true));
  sceneManager.on('sceneUpdated', sync);
  sceneManager.on('sceneCleared', sync);

  // Lights that existed before binding (e.g. restored from a project).
  for (const object of sceneManager.objects.values()) {
    if (object.isLight) {
      lightManagerMap.set(object, sceneManager);
      ensureLightHelper(object);
    }
  }
  enforceShadowBudget(sceneManager, sceneManager.getActiveObject?.());
  sync();
}

export function removeLightHelper(light) {
  if (!light) return;
  const helper = getLightHelper(light);
  if (helper) {
    disposeGroupResources(helper);
    if (helper.parent) helper.parent.remove(helper);
  }
  light.userData.lightHelper = null;
  light.userData.lightHelperSelected = false;

  const overlay = getInfluenceOverlay(light);
  if (overlay) {
    disposeGroupResources(overlay);
    if (overlay.parent) overlay.parent.remove(overlay);
  }
  light.userData.influenceOverlay = null;

  const proxy = getLightProxy(light);
  if (proxy) {
    proxy.geometry?.dispose?.();
    proxy.material?.dispose?.();
    if (proxy.parent) proxy.parent.remove(proxy);
    lightProxyMap.delete(light);
  }
  lightManagerMap.delete(light);
}

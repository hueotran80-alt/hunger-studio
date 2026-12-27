import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  ensureLightHelper,
  bindLightHelpers,
  removeLightHelper,
  setLightInfluence,
  getLightInfluenceInfo,
  refreshLightHelper
} from '../js/core/light-helper.js';

let passed = 0;
const test = (name, fn) => {
  fn();
  passed += 1;
  console.log(`ok   ${name}`);
};

class MockSceneManager {
  constructor() {
    this.objects = new Map();
    this.handlers = {};
    this.active = null;
    this.lightOverlaysEnabled = true;
  }
  on(event, cb) { (this.handlers[event] = this.handlers[event] || []).push(cb); }
  emit(event, payload = {}) { (this.handlers[event] || []).forEach((cb) => cb(payload)); }
  getActiveObject() { return this.active; }
  selectActive(object) {
    this.active = object;
    this.emit('selectionChanged', { active: object });
  }
}

function selectionHalo(helper) {
  return helper.children.find((child) => child.userData?.isLightSelectionHalo);
}

function visibleSymbols(helper) {
  return helper.children.filter((child) => child.visible && !child.userData?.isLightSelectionHalo);
}

function assertHelperFlags(light) {
  const helpers = light.children.filter((child) => (
    child.userData?.isLightHelper
    || child.userData?.isInfluenceOverlay
    || child.userData?.isLightProxy
  ));
  assert.ok(helpers.length > 0);
  for (const helper of helpers) {
    helper.traverse((node) => {
      assert.ok(!node.isLineLoop, 'Three WebGPURenderer cannot draw LineLoop');
      assert.equal(node.userData.isHelper, true, `${node.name || node.type} missing isHelper`);
      assert.equal(node.userData.isSystemObject, true, `${node.name || node.type} missing isSystemObject`);
      assert.equal(node.userData.selectable, false, `${node.name || node.type} is selectable`);
      assert.equal(node.castShadow, false);
      assert.equal(node.receiveShadow, false);
    });
  }
}

function makeManager(...lights) {
  const manager = new MockSceneManager();
  lights.forEach((light, index) => manager.objects.set(`light-${index}`, light));
  bindLightHelpers(manager);
  return manager;
}

test('ensureLightHelper creates one visible, non-selectable system gizmo by default', () => {
  const light = new THREE.PointLight(0xff8800, 1);
  const helper = ensureLightHelper(light);
  assert.ok(helper, 'helper missing');
  assert.equal(helper.parent, light);
  assert.equal(helper.userData.isLightHelper, true);
  assert.equal(helper.visible, true);
  assert.equal(light.userData.lightHelper, helper);
  assert.equal(selectionHalo(helper).visible, false);
  assert.equal(light.children.some((child) => child.userData?.isInfluenceOverlay), false);
  assertHelperFlags(light);
  const rings = helper.children.filter(o => o.isLine && !o.isLineSegments);
  assert.ok(rings.length > 0);
  for (const line of rings) {
    const p = line.geometry.getAttribute('position');
    assert.ok(p.count > 3);
    assert.deepEqual(new THREE.Vector3().fromBufferAttribute(p,0),
      new THREE.Vector3().fromBufferAttribute(p,p.count-1));
  }
});

test('ensureLightHelper is idempotent', () => {
  const light = new THREE.SpotLight(0xffffff, 1);
  const first = ensureLightHelper(light);
  const second = ensureLightHelper(light);
  assert.equal(first, second);
  assert.equal(light.children.filter((c) => c.userData.isLightHelper).length, 1);
});

test('cloned light adopts its cloned gizmo instead of the original', () => {
  const light = new THREE.DirectionalLight(0xffffff, 1);
  const original = ensureLightHelper(light);
  const clone = light.clone();
  const adopted = ensureLightHelper(clone);
  assert.notEqual(adopted, original);
  assert.equal(adopted.parent, clone);
  assert.equal(clone.userData.lightHelper, adopted);
  assert.equal(clone.children.filter((c) => c.userData.isLightHelper).length, 1);
  assertHelperFlags(clone);
});

test('unselected lights keep compact point-circle gizmos visible', () => {
  const manager = new MockSceneManager();
  const a = new THREE.PointLight(0xffffff, 1);
  const b = new THREE.PointLight(0xffffff, 1);
  manager.objects.set('a', a);
  manager.objects.set('b', b);
  bindLightHelpers(manager);

  for (const light of [a, b]) {
    const helper = light.userData.lightHelper;
    assert.equal(helper.visible, true);
    assert.equal(helper.userData.gizmoType, 'point');
    assert.equal(helper.userData.selected, false);
    assert.equal(selectionHalo(helper).visible, false);
    assert.equal(visibleSymbols(helper).length, 1);
    assert.equal(visibleSymbols(helper)[0].type, 'Line');
    assertHelperFlags(light);
    assert.equal(helper.children.some((child) => child.geometry?.type === 'SphereGeometry'), false);
  }
});

test('selected light gains a halo without changing physical light properties', () => {
  const a = new THREE.PointLight(0x66ccff, 37, 9, 2);
  const b = new THREE.PointLight(0xffffff, 1);
  const manager = makeManager(a, b);
  const before = {
    intensity: a.intensity,
    color: a.color.getHex(),
    distance: a.distance,
    decay: a.decay,
    visible: a.visible,
  };

  manager.selectActive(a);
  assert.equal(a.userData.lightHelper.visible, true);
  assert.equal(b.userData.lightHelper.visible, true);
  assert.equal(selectionHalo(a.userData.lightHelper).visible, true);
  assert.equal(selectionHalo(b.userData.lightHelper).visible, false);
  assert.deepEqual({
    intensity: a.intensity,
    color: a.color.getHex(),
    distance: a.distance,
    decay: a.decay,
    visible: a.visible,
  }, before);
  assertHelperFlags(a);
});

test('turning light overlays off hides every helper, halo, proxy and influence', () => {
  const a = new THREE.PointLight(0xffffff, 1);
  const b = new THREE.SpotLight(0xffffff, 1);
  const manager = makeManager(a, b);
  manager.selectActive(a);
  setLightInfluence(a, true);
  assert.equal(a.userData.influenceOverlay.visible, true);

  manager.lightOverlaysEnabled = false;
  manager.emit('selectionChanged', { active: a });
  for (const light of [a, b]) {
    assert.equal(light.userData.lightHelper.visible, false);
    assert.equal(selectionHalo(light.userData.lightHelper).visible, false);
    assert.equal(light.children.find((child) => child.userData?.isLightProxy).visible, false);
  }
  assert.equal(a.userData.influenceOverlay.visible, false);

  refreshLightHelper(a);
  assert.equal(a.userData.lightHelper.visible, false, 'refresh must preserve the overlays-off state');
  assert.equal(a.userData.influenceOverlay.visible, false, 'refresh must not force influence on');

  manager.lightOverlaysEnabled = true;
  manager.emit('selectionChanged', { active: a });
  assert.equal(a.userData.lightHelper.visible, true);
  assert.equal(b.userData.lightHelper.visible, true);
  assert.equal(a.userData.influenceOverlay.visible, true);
});

test('influence analysis is default-off and informational lookup does not enable it', () => {
  const light = new THREE.PointLight(0xffffff, 10, 8, 2);
  const manager = makeManager(light);
  manager.selectActive(light);
  assert.equal(Boolean(light.userData.showInfluence), false);
  assert.equal(light.children.some((child) => child.userData?.isInfluenceOverlay), false);

  const info = getLightInfluenceInfo(light);
  assert.equal(info.range, 8);
  assert.equal(Boolean(light.userData.showInfluence), false);
  assert.equal(light.userData.influenceOverlay.visible, false);
});

test('opted-in influence is visible only for the selected light', () => {
  const a = new THREE.PointLight(0xffffff, 10, 8, 2);
  const b = new THREE.PointLight(0xffffff, 10, 8, 2);
  const manager = makeManager(a, b);
  assert.equal(setLightInfluence(a, true), true);
  assert.equal(setLightInfluence(b, true), true);
  assert.equal(a.userData.influenceOverlay.visible, false);
  assert.equal(b.userData.influenceOverlay.visible, false);

  manager.selectActive(a);
  assert.equal(a.userData.influenceOverlay.visible, true);
  assert.equal(b.userData.influenceOverlay.visible, false);

  manager.selectActive(b);
  assert.equal(a.userData.influenceOverlay.visible, false);
  assert.equal(b.userData.influenceOverlay.visible, true);

  manager.selectActive(null);
  assert.equal(a.userData.influenceOverlay.visible, false);
  assert.equal(b.userData.influenceOverlay.visible, false);
  assertHelperFlags(a);
  assertHelperFlags(b);
});

test('invisible light hides its gizmo, halo, proxy and influence until visible again', () => {
  const light = new THREE.PointLight(0xffffff, 10, 8, 2);
  light.visible = false;
  const manager = makeManager(light);
  manager.selectActive(light);
  setLightInfluence(light, true);
  assert.equal(light.userData.lightHelper.visible, false);
  assert.equal(selectionHalo(light.userData.lightHelper).visible, false);
  assert.equal(light.children.find((child) => child.userData?.isLightProxy).visible, false);
  assert.equal(light.userData.influenceOverlay.visible, false);

  light.visible = true;
  manager.emit('sceneUpdated', { object: light });
  assert.equal(light.userData.lightHelper.visible, true);
  assert.equal(selectionHalo(light.userData.lightHelper).visible, true);
  assert.equal(light.userData.influenceOverlay.visible, true);
});

test('spot gizmo is a compact cone and refreshes when its angle changes', () => {
  const light = new THREE.SpotLight(0xffffff, 20, 6, Math.PI / 8, 0.3, 2);
  const manager = makeManager(light);
  manager.selectActive(light);
  const helper = light.userData.lightHelper;
  assert.equal(helper.userData.gizmoType, 'spot');
  const cone = visibleSymbols(helper).find((child) => child.userData?.gizmoRadius !== undefined);
  assert.ok(cone, 'spot cone missing');
  const oldRadius = cone.userData.gizmoRadius;
  const oldGeometry = cone.geometry;
  assert.ok(oldRadius > 0 && oldRadius <= 0.62);

  light.angle = Math.PI / 4;
  refreshLightHelper(light);
  const refreshedCone = visibleSymbols(helper).find((child) => child.userData?.gizmoRadius !== undefined);
  assert.notEqual(refreshedCone.geometry, oldGeometry);
  assert.ok(refreshedCone.userData.gizmoRadius > oldRadius);
});

test('area gizmo is a four-point rectangle and refreshes when its size changes', () => {
  const light = new THREE.RectAreaLight(0xffffff, 5, 4, 1);
  const manager = makeManager(light);
  manager.selectActive(light);
  const helper = light.userData.lightHelper;
  assert.equal(helper.userData.gizmoType, 'area');
  let rectangle = visibleSymbols(helper)[0];
  assert.equal(rectangle.type, 'Line');
  const points = rectangle.geometry.attributes.position;
  assert.equal(points.count, 5); // 4 corners + explicit closing point
  assert.deepEqual(new THREE.Vector3().fromBufferAttribute(points,0),
    new THREE.Vector3().fromBufferAttribute(points,4));
  rectangle.geometry.computeBoundingBox();
  let size = rectangle.geometry.boundingBox.getSize(new THREE.Vector3());
  assert.ok(Math.abs(size.x - 0.72) < 1e-6);
  assert.ok(Math.abs(size.y - 0.18) < 1e-6);
  const oldGeometry = rectangle.geometry;

  light.width = 2;
  light.height = 2;
  refreshLightHelper(light);
  rectangle = visibleSymbols(helper)[0];
  assert.notEqual(rectangle.geometry, oldGeometry);
  rectangle.geometry.computeBoundingBox();
  size = rectangle.geometry.boundingBox.getSize(new THREE.Vector3());
  assert.ok(Math.abs(size.x - 0.72) < 1e-6);
  assert.ok(Math.abs(size.y - 0.72) < 1e-6);
});

test('influence geometry and info refresh for distance and spot angle changes', () => {
  const point = new THREE.PointLight(0xffcc88, 45, 8, 2);
  const manager = makeManager(point);
  manager.selectActive(point);
  setLightInfluence(point, true);
  const oldPointGeometry = point.userData.influenceOverlay.children[0].geometry;
  point.distance = 12;
  refreshLightHelper(point);
  assert.equal(getLightInfluenceInfo(point).range, 12);
  assert.equal(getLightInfluenceInfo(point).illuminanceAt1m, 45);
  assert.notEqual(point.userData.influenceOverlay.children[0].geometry, oldPointGeometry);

  const spot = new THREE.SpotLight(0xffffff, 20, 6, Math.PI / 4, 0.3, 2);
  manager.objects.set('spot', spot);
  manager.emit('objectAdded', { object: spot });
  manager.selectActive(spot);
  setLightInfluence(spot, true);
  let info = getLightInfluenceInfo(spot);
  assert.equal(info.length, 6);
  assert.ok(Math.abs(info.range - 6) < 1e-6);
  assert.ok(Math.abs(info.angle - Math.PI / 4) < 1e-6);

  spot.distance = 10;
  spot.angle = Math.PI / 6;
  refreshLightHelper(spot);
  info = getLightInfluenceInfo(spot);
  assert.equal(info.length, 10);
  assert.ok(Math.abs(info.range - 10 * Math.tan(Math.PI / 6)) < 1e-6);
  assert.ok(Math.abs(info.angle - Math.PI / 6) < 1e-6);
  assert.equal(getLightInfluenceInfo(new THREE.AmbientLight()).range, 0);
});

test('removeLightHelper detaches gizmo, influence and proxy references', () => {
  const light = new THREE.PointLight(0xffffff, 1);
  const manager = makeManager(light);
  manager.selectActive(light);
  setLightInfluence(light, true);
  const helper = light.userData.lightHelper;
  const overlay = light.userData.influenceOverlay;
  const proxy = light.children.find((child) => child.userData?.isLightProxy);

  removeLightHelper(light);
  assert.equal(helper.parent, null);
  assert.equal(overlay.parent, null);
  assert.equal(proxy.parent, null);
  assert.equal(light.userData.lightHelper, null);
  assert.equal(light.userData.influenceOverlay, null);
  assert.equal(light.userData.lightHelperSelected, false);
  assert.equal(light.children.some((child) => (
    child.userData?.isLightHelper || child.userData?.isInfluenceOverlay || child.userData?.isLightProxy
  )), false);
});

console.log(`\nALL ${passed} LIGHT HELPER TESTS PASSED`);

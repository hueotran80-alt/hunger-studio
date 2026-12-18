/** Production glTF, editor, timeline and deterministic loader gate shared by Track 4.2.9 tests. */
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { SceneManager } from '../../js/core/scene-manager.js';
import { TimelineEngine } from '../../js/animation/timeline-engine.js';
import { StudioExporter } from '../../js/exporters/export-import.js';
import { RapidStudio } from '../../js/scripting/rapid-api.js';

// Self-contained glTF 2.0 binary: one triangle, a nested node and two translation keys.
function makeGLB() {
  const bin = Buffer.from(new Float32Array([
    0, 0, 0, 1, 0, 0, 0, 1, 0, // Triangle
    0, 1, 0, 0, 0, 1, 0, 0, // Animation times and translations
  ]).buffer);
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Nested', children: [1] }, { name: 'Tip', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    animations: [{
      name: 'Walk', samplers: [{ input: 1, output: 2 }],
      channels: [{ sampler: 0, target: { node: 1, path: 'translation' } }],
    }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [[0, 36], [36, 8], [44, 24]].map(([byteOffset, byteLength]) =>
      ({ buffer: 0, byteOffset, byteLength })),
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
      { bufferView: 2, componentType: 5126, count: 2, type: 'VEC3' },
    ],
  }));
  const pad = Buffer.alloc((4 - json.length % 4) % 4, 32);
  const header = (...nums) => Buffer.from(new Uint32Array(nums).buffer);
  const len = json.length + pad.length;
  return new Uint8Array(Buffer.concat([
    header(0x46546c67, 2, 28 + len + bin.length, len, 0x4e4f534a), json, pad, header(bin.length, 0x004e4942), bin,
  ]));
}
function fixture(t) {
  const scene = new THREE.Scene(), sm = new SceneManager(scene);
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(5, 6, 7);
  const target = new THREE.Vector3(1, 2, 3);
  camera.lookAt(target);
  const controls = { target, update: () => camera.lookAt(target) };
  const engine = { scene, camera, controls, sceneManager: sm };
  const timeline = new TimelineEngine({ sceneManager: sm, engine });
  const exp = new StudioExporter({ scene, camera, sceneManager: sm, engine, timelineEngine: timeline });
  const studio = new RapidStudio({ scene, camera, sceneManager: sm, engine, THREE });
  studio._exporter = exp; sm.studio = studio;
  const old = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  old.name = 'old'; old.position.set(2, 3, 4);
  sm.addObject(old, null, true, false);
  timeline.insertKeyframe(old, 7);
  const load = (options = {}) =>
    studio.loadHumanWithAnimation({ url: makeGLB(), showSkeleton: false, keepScene: true, ...options });
  t.after(() => sm.clearScene());
  return { scene, sm, camera, controls, timeline, exp, studio, old, load };
}
const names = (items) => Array.from(items, (o) => o.name);
const cameraState = ({ camera, controls }) =>
  [camera.position, camera.quaternion, controls.target].map((value) => value.toArray());
function state(f) {
  const { sm, timeline, studio, scene } = f;
  return {
    roots: names(sm.rootContainer.children), objects: [...sm.objects.values()].map(o => o.uuid).sort(),
    selected: [...sm.selectedObjects].map(o => o.uuid), active: sm.activeObject?.uuid,
    undo: sm.undoStack.length, redo: sm.redoStack.length,
    camera: cameraState(f),
    timeline: [timeline.currentFrame, timeline.endFrame, ...timeline.tracks.keys()],
    clips: [...timeline.clips.keys()], mixer: studio._characterMixerRoot?.uuid,
    helpers: scene.children.filter(o => o.isSkeletonHelper).map(o => o.uuid),
  };
}
function disposals(...resources) {
  const counts = resources.map(() => 0);
  resources.forEach((resource, i) => resource.addEventListener('dispose', () => { counts[i]++; }));
  return counts;
}
// No sleeps: the gate prevents completion until an actual timeout/abort/edit has occurred.
// A held parse can ignore cancellation just as an in-flight decoder can.
function pauseDecode(t, { before = false, method = 'parseAsync' } = {}) {
  const started = Promise.withResolvers(), resume = Promise.withResolvers(), completed = Promise.withResolvers();
  const original = GLTFLoader.prototype[method];
  let counts;
  t.mock.method(GLTFLoader.prototype, method, async function (...args) {
    try {
      if (before) { started.resolve(); await resume.promise; }
      const parsed = await original.apply(this, args);
      const mesh = parsed.scene.getObjectByName('Tip');
      counts = disposals(mesh.geometry, mesh.material);
      if (!before) { started.resolve(); await resume.promise; }
      return parsed;
    } catch (error) {
      started.reject(error);
      throw error;
    } finally {
      completed.resolve();
    }
  }, { times: 1 });
  return {
    started: started.promise, async release() {
      resume.resolve();
      await completed.promise;
      await nextTurn(); // Include continuations queued by the decoder and import pipeline.
      return counts;
    },
  };
}
function changes(f) {
  const events = [];
  for (const event of ['objectAdded', 'objectRemoved', 'selectionChanged', 'historyChanged']) {
    f.sm.on(event, () => events.push(event));
  }
  for (const event of ['clipAttached', 'animationsImported']) {
    f.timeline.on(event, () => events.push(event));
  }
  return events;
}

export { makeGLB, fixture, names, cameraState, state, disposals, pauseDecode, changes };

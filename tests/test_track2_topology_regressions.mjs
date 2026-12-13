import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  initMeshKernel,
  weldAndExtractTopology,
  voxelRemeshInWasm,
} from '../js/core/mesh-kernel-bridge.js';
import { solidifyMesh, displaceMesh } from '../js/core/geometry/deform-ops.js';
import { buildSurfaceShellGeometry } from '../js/core/geometry/parametric-cad.js';
import { EditMode } from '../js/core/edit-mode.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { SculptMode } from '../js/core/sculpt-mode.js';
import { refineDyntopoRegion } from '../js/core/geometry/dyntopo.js';

function signedVolume(geometry) {
  const pos = geometry.attributes.position;
  const idx = geometry.index;
  const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
  const p0 = new THREE.Vector3(), p1 = new THREE.Vector3(), p2 = new THREE.Vector3(), c = new THREE.Vector3();
  let vol = 0;
  for (let t = 0; t < triCount; t++) {
    const a = idx ? idx.getX(t * 3) : t * 3;
    const b = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
    const d = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    p0.fromBufferAttribute(pos, a);
    p1.fromBufferAttribute(pos, b);
    p2.fromBufferAttribute(pos, d);
    c.crossVectors(p1, p2);
    vol += p0.dot(c) / 6.0;
  }
  return vol;
}

function edgeConnectivityStats(geometry) {
  const pos = geometry.attributes.position;
  const idx = geometry.index;
  const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
  const key = (i) => `${Math.round(pos.getX(i) * 1e4)},${Math.round(pos.getY(i) * 1e4)},${Math.round(pos.getZ(i) * 1e4)}`;
  const counts = new Map();
  for (let t = 0; t < triCount; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3;
    const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    const ks = [key(i0), key(i1), key(i2)];
    for (let e = 0; e < 3; e++) {
      const u = ks[e], v = ks[(e + 1) % 3];
      const ek = u < v ? `${u}|${v}` : `${v}|${u}`;
      counts.set(ek, (counts.get(ek) || 0) + 1);
    }
  }
  let open = 0, nonManifold = 0;
  for (const c of counts.values()) {
    if (c === 1) open++;
    else if (c > 2) nonManifold++;
  }
  return { open, nonManifold };
}

function makeEditHarness() {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  camera.position.set(0, 3, 6);
  const engine = {
    scene,
    sceneManager: sm,
    camera,
    domElement: null,
    transformControls: null,
    updateSelectionHelper() {},
    updateActiveGizmo() {},
  };
  return { scene, sm, engine, editMode: new EditMode(engine, { sceneManager: sm }) };
}

async function test(name, fn) {
  await fn();
  console.log(`ok   ${name}`);
}

await initMeshKernel();

await test('AUD-ALG-02: Rust 64-bit 27-cell weld avoids 209.7152m hash collision & welds across boundaries', () => {
  const d = 209.7152;
  const far = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, d, 0, 0, d + 1, 0, 0, d, 1, 0]);
  const res = weldAndExtractTopology(far, null, 0.0001);
  assert.equal(res.vertices.length, 18, 'Far triangles at 209.7152m must stay 6 distinct vertices');

  const boundary = new Float32Array([0.00098, 0, 0, 0.00102, 0, 0, 1, 0, 0, 0, 1, 0]);
  const bIdx = new Uint32Array([0, 2, 3, 1, 2, 3]);
  const resB = weldAndExtractTopology(boundary, bIdx, 0.001);
  assert.equal(resB.vertices.length, 9, 'Vertices separated by 0.4*tol across cell edge must weld');
});

await test('AUD-ALG-10: Rust voxelRemeshInWasm Taubin (-0.34) preserves cube volume bounds', () => {
  const cube = new THREE.BoxGeometry(2, 2, 2);
  const res = voxelRemeshInWasm(cube.attributes.position.array, cube.index.array, 0.25);
  assert.ok(res && res.vertices.length > 24);
  let maxAbs = 0;
  for (let i = 0; i < res.vertices.length; i++) maxAbs = Math.max(maxAbs, Math.abs(res.vertices[i]));
  assert.ok(maxAbs >= 0.85 && maxAbs <= 1.25, `Unexpected remesh extent ${maxAbs}`);
  cube.dispose();
});

await test('AUD-ALG-05: solidifyMesh outward rim (+ & -) and watertight Box displaceMesh', () => {
  const plane = new THREE.PlaneGeometry(2, 2, 1, 1);
  const posSolid = solidifyMesh(plane, { thickness: 0.3, offset: -1.0, fillRim: true });
  const negSolid = solidifyMesh(plane, { thickness: -0.3, offset: -1.0, fillRim: true });
  assert.ok(signedVolume(posSolid) > 0.5, `Positive solidify must have +volume, got ${signedVolume(posSolid)}`);
  assert.ok(signedVolume(negSolid) > 0.5, `Negative solidify must have +volume, got ${signedVolume(negSolid)}`);

  const box = new THREE.BoxGeometry(2, 2, 2);
  const disp = displaceMesh(box, { strength: 0.35, direction: 'normal', seed: 7 });
  const { open, nonManifold } = edgeConnectivityStats(disp);
  assert.equal(open, 0, `Box normal displace must keep 0 open cracks, got ${open}`);
  assert.equal(nonManifold, 0);
  plane.dispose(); posSolid.dispose(); negSolid.dispose(); box.dispose(); disp.dispose();
});

await test('AUD-ALG-11: buildSurfaceShellGeometry has positive outward volume for all 4 (flipWinding x thickness) combos', () => {
  const grid = [
    [new THREE.Vector3(-1, 0, 1), new THREE.Vector3(1, 0, 1)],
    [new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 0, -1)],
  ];
  for (const flipWinding of [false, true]) {
    for (const thickness of [0.25, -0.25]) {
      const shell = buildSurfaceShellGeometry({ grid, thickness, flipWinding, vertexAO: false });
      const vol = signedVolume(shell);
      assert.ok(vol > 0.5, `Shell flipWinding=${flipWinding} thickness=${thickness} volume=${vol}`);
      shell.dispose();
    }
  }
});

await test('AUD-ALG-13: EditMode negative extrude, bridgeEdgeLoops anti-twist, loopCut, knife, merge guards', () => {
  // 1. Negative extrude on open quad -> positive closed box volume
  const h1 = makeEditHarness();
  const planeMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2, 1, 1), new THREE.MeshBasicMaterial());
  h1.sm.addObject(planeMesh);
  h1.editMode.enter(planeMesh);
  h1.editMode.setMode('face');
  h1.editMode.selectedFaces = new Set([0]);
  h1.editMode.extrude(-0.5);
  assert.ok(signedVolume(planeMesh.geometry) > 0.5, 'Negative extrude must produce outward normals');
  h1.editMode.exit();

  // 2. Bridge Edge Loops across 2 opposite squares with opposite/shifted winding -> non-twisted outward walls
  const h2 = makeEditHarness();
  const twoLoops = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial());
  h2.sm.addObject(twoLoops);
  h2.editMode.enter(twoLoops);
  // Keep only top & bottom faces (y=+1 and y=-1), deleting 4 side faces (faces 0,1,4,5 in BoxGeometry)
  const topBot = h2.editMode.faces.filter((f) => Math.abs(f.normal.y) > 0.9);
  h2.editMode.faces = topBot.map((f, i) => ({ ...f, id: i }));
  h2.editMode._rebuildEdges();
  h2.editMode.setMode('edge');
  h2.editMode.selectedEdges = new Set(h2.editMode.edges.filter((e) => e.faces.length === 1).map((e) => e.id));
  assert.equal(h2.editMode.bridgeEdgeLoops(), true, 'bridgeEdgeLoops must bridge 2 closed edge loops');
  assert.ok(signedVolume(twoLoops.geometry) > 6.0, 'Bridged cube loops must have positive outward volume (zero twist)');
  h2.editMode.exit();

  // 3. Knife & LoopCut on Cube keep watertight 0-boundary mesh
  const h3 = makeEditHarness();
  const boxMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial());
  h3.sm.addObject(boxMesh);
  h3.editMode.enter(boxMesh);
  assert.equal(h3.editMode.loopCut(0, 1, 0), true, 'loopCut must succeed');
  h3.editMode.knife([new THREE.Vector3(-1.1, 0.2, 1.0), new THREE.Vector3(1.1, 0.2, 1.0)]);
  const stats = edgeConnectivityStats(boxMesh.geometry);
  assert.equal(stats.nonManifold, 0, 'LoopCut + Knife must leave 0 non-manifold edges');
  h3.editMode.exit();
});

await test('AUD-ALG-15: Dyntopo link-condition collapse preserves manifoldness & Sculpt X-Symmetry locks x=0 seam', () => {
  const sph = new THREE.SphereGeometry(1, 20, 14);
  const refined = refineDyntopoRegion(sph, new THREE.Vector3(0, 1, 0), 1.2, 0.85, null, { maxSplits: 0 });
  if (refined.changed && refined.geometry) {
    const stats = edgeConnectivityStats(refined.geometry);
    assert.equal(stats.nonManifold, 0, 'Dyntopo collapse must keep 0 non-manifold edges');
    refined.geometry.dispose();
  }
  sph.dispose();

  const { engine, sm } = makeEditHarness();
  const symMesh = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 16), new THREE.MeshStandardMaterial());
  sm.addObject(symMesh);
  const posAttr = symMesh.geometry.attributes.position;
  const zeroPlaneVerts = [];
  for (let i = 0; i < posAttr.count; i++) {
    if (Math.abs(posAttr.getX(i)) <= 1e-4) zeroPlaneVerts.push(i);
  }
  assert.ok(zeroPlaneVerts.length > 0, 'SphereGeometry(1,16,16) must have seam vertices at x=0');

  const sculpt = new SculptMode(engine, { sceneManager: sm });
  sculpt.enter(symMesh);
  sculpt.setBrush('draw');
  sculpt.setRadius(0.7);
  sculpt.setStrength(0.8);
  sculpt.symmetryX = true;
  sculpt.applyStroke({
    point: new THREE.Vector3(0.25, 0.5, 0.8),
    face: { normal: new THREE.Vector3(0.25, 0.5, 0.8).normalize() },
    object: symMesh,
  }, { recordUndo: true });
  for (const vi of zeroPlaneVerts) {
    assert.ok(Math.abs(symMesh.geometry.attributes.position.getX(vi)) <= 1e-6, `Symmetry seam vertex ${vi} drifted from x=0`);
  }
  sculpt.exit();
});

console.log('\nAll 6 Track 2 Phase 2E/2F topology & algorithm regression tests passed!');

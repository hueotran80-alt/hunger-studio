import assert from 'node:assert/strict';
import * as T from 'three';
import { repairMeshGeometry } from '../../js/core/geometry/mesh-repair.js';
import { initMeshKernel } from '../../js/core/mesh-kernel-bridge.js';

function duplicateFirst(x = 0) {
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.Float32BufferAttribute([0,0,0, x,0,0, 1,0,0, 0,1,0], 3));
  g.setAttribute('tag', new T.Uint8BufferAttribute([1,1,2,3], 1, true));
  g.setIndex([1,2,3]);
  return g;
}

export async function checkRepairData(repair = repairMeshGeometry) {
  await initMeshKernel();
  for (const forceJs of [false, true]) {
    // A second valid triangle keeps the mutant runnable. It misreads source
    // vertices instead of merely tripping the empty-mesh rejection.
    const two = new T.BufferGeometry();
    two.setAttribute('position',new T.Float32BufferAttribute([0,0,0, 0,0,0, 1,0,0, 0,1,0, 0,0,1],3));
    two.setIndex([1,2,3, 2,3,4]);
    const pair = repair(two, {forceJs});
    assert.equal(pair.report.after.tris, 2, 'Weld must read original vertex representatives');
    for (const surface of [new T.BoxGeometry(), new T.PlaneGeometry()]) {
      const fixed = repair(surface, {forceJs, fillSmallHoles:true});
      assert.equal(fixed.report.filledHoles, 0, 'Never cap UV seams or the outside of a plane');
      assert.equal(fixed.geometry.index.count, surface.index.count);
    }
    const g = duplicateFirst();
    const { geometry, report } = repair(g, { forceJs });
    assert.equal(report.accelBackend, forceJs ? 'js' : 'rust-wasm');
    assert.deepEqual([...geometry.attributes.position.array], [0,0,0,1,0,0,0,1,0], 'Weld must read original vertex representatives');
    assert.deepEqual([...geometry.attributes.tag.array], [1,2,3]);
    assert.equal(geometry.attributes.tag.normalized, true);
    assert.deepEqual([...g.index.array], [1,2,3]);

    // Nearly equal positions across cell boundaries with distinct hard normals and morphs.
    const seam = duplicateFirst(0.00008);
    seam.setIndex([0,2,3, 1,3,2]);
    seam.setAttribute('normal', new T.Float32BufferAttribute([0,0,1,0,0,-1,0,1,0,1,0,0],3));
    const opts = { forceJs, fixNormals: false };
    assert.equal(repair(seam, opts).geometry.attributes.position.count, 4);
    seam.morphAttributes.position = [seam.attributes.normal.clone()];
    seam.deleteAttribute('normal');
    assert.equal(repair(seam, {...opts, preserveUvSeams:false}).geometry.attributes.position.count, 4);
    delete seam.morphAttributes.position;
    assert.equal(repair(seam, opts).geometry.attributes.position.count, 3);
    const bad = duplicateFirst();
    bad.setIndex([0,1,9]);
    assert.throws(() => repair(bad, opts), /index/i);
    bad.setIndex([0,1,2]);
    assert.throws(() => repair(bad, opts), /empty|all triangles/i);
    bad.attributes.position.setX(1, NaN);
    assert.throws(() => repair(bad, opts), /finite/i);
    const normalOnly = repair(g, {weld:false, removeDegenerate:false, forceJs}).geometry;
    assert.deepEqual([...normalOnly.index.array], [1,2,3]);
    assert.equal(normalOnly.attributes.position.count, 4);
  }
}

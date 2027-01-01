import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as T from 'three';
import {isUnassignedClay} from '../js/core/editable-material.js';
import {getDimensions, applyPropValue, evaluateNumericExpression} from '../js/ui/inspector/transform-section.js';

test('local dimensions stay absolute with a rotated parent, arbitrary orientation and mirror', () => {
  const parent = new T.Group();
  parent.position.y = -4;
  parent.scale.set(2, 3, 4);
  parent.rotation.x = 1;
  const box = new T.Mesh(new T.BoxGeometry(3, 1, 2));
  parent.add(box);
  for (const angle of [0, 45, 90]) {
    box.rotation.y = T.MathUtils.degToRad(angle);
    box.scale.set(-1, 1, 1);
    const insp = {targetObject: box};
    for (const val of [4, 4, 0, -1, NaN]) {
      applyPropValue(insp, 'dim', 'x', val);
      assert.deepEqual(getDimensions(box), {x:4, y:1, z:2});
      assert.equal(box.scale.x, -4/3);
    }
  }
  parent.updateMatrixWorld();
  const bounds = new T.Box3().setFromObject(box, true);
  assert.ok(Math.abs(bounds.getSize(new T.Vector3()).x - 4) < 1e-6);
});

test('group dimensions include children, skip helpers, and do not mutate transforms', () => {
  const group = new T.Group();
  const child = new T.Mesh(new T.BoxGeometry(2, 3, 4));
  child.position.x = 60;
  child.rotation.y = Math.PI/2;
  const helper = new T.Mesh(new T.BoxGeometry(99, 99, 99));
  helper.userData.isHelper = true;
  group.add(child, helper);
  group.scale.z = 3;
  assert.ok(Math.abs(getDimensions(group).z-6)<1e-6);
  assert.equal(getDimensions(group).x, 4);
  assert.equal(child.position.x, 60);
});

test('size edits use referenced vertices, including a rotated asymmetric child and instances', () => {
  const tri=new T.BufferGeometry();
  tri.setAttribute('position',new T.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0, 45,45,45],3));
  tri.setIndex([0,1,2]);
  const root=new T.Group(), branch=new T.Group(), mesh=new T.Mesh(tri);
  root.add(branch); branch.add(mesh); branch.rotation.z=Math.PI/4;
  root.scale.y=-1;
  assert.ok(Math.abs(getDimensions(root).y-Math.SQRT1_2)<1e-10);
  applyPropValue({targetObject:root},'dim','y',.25);
  root.updateMatrixWorld();
  const y=[0,1,2].map(i=>new T.Vector3().fromBufferAttribute(tri.attributes.position,i).applyMatrix4(mesh.matrixWorld).y);
  assert.ok(Math.abs(Math.max(...y)-Math.min(...y)-.25)<1e-10);
  assert.ok(root.scale.y<0);
  const instances=new T.InstancedMesh(tri,mesh.material,2);
  const rotation=new T.Matrix4().makeRotationZ(Math.PI/4);
  instances.setMatrixAt(0,rotation);
  instances.setMatrixAt(1,rotation.setPosition(0,2,0));
  assert.ok(Math.abs(getDimensions(instances).y-2-Math.SQRT1_2)<1e-6);
  // setMatrixAt writes through immediately, before the GPU upload flag changes.
  instances.setMatrixAt(1,rotation.setPosition(0,4,0));
  assert.ok(Math.abs(getDimensions(instances).y-4-Math.SQRT1_2)<1e-6);
  instances.count=1;
  assert.ok(Math.abs(getDimensions(instances).y-Math.SQRT1_2)<1e-6);
  mesh.geometry.attributes.position.setY(2,3);
  mesh.geometry.attributes.position.needsUpdate=true;
  assert.ok(Math.abs(getDimensions(root).y-.75)<1e-10);
});

test('inspector uses the current morph weights and skeleton pose, not their union or bind pose', () => {
  const g=new T.BufferGeometry();
  g.setAttribute('position',new T.Float32BufferAttribute([0,0,0,1,0,0,0,1,0],3));
  g.morphAttributes.position=[new T.Float32BufferAttribute([0,0,0,1,0,0,0,3,0],3)];
  const mesh=new T.Mesh(g);
  for (const weight of [0,.25,1,.5]) {
    mesh.morphTargetInfluences[0]=weight;
    assert.equal(getDimensions(mesh).y,1+weight*2);
  }
  g.setAttribute('skinIndex',new T.Uint16BufferAttribute([0,0,0,0,0,0,0,0,1,0,0,0],4));
  g.setAttribute('skinWeight',new T.Float32BufferAttribute([1,0,0,0,1,0,0,0,1,0,0,0],4));
  const skin=new T.SkinnedMesh(g), base=new T.Bone(), tip=new T.Bone();
  skin.add(base);base.add(tip);skin.bind(new T.Skeleton([base,tip]));
  assert.equal(getDimensions(skin).y,1);
  tip.position.y=4;
  assert.equal(getDimensions(skin).y,5);
});

test('metric suffixes resolve to metres and malformed input does not become a partial edit', () => {
  for (const text of ['10mm', '1 cm', '0.01m', '1e-2', '1 / 100']) {
    assert.equal(evaluateNumericExpression(text, null), .01);
  }
  for (const text of ['4+', '1/0', '3e', '2foo', '1.2.3', '']) {
    assert.equal(evaluateNumericExpression(text, null), null);
  }
});

test('legacy clay can carry authored PBR, paint, maps or graph data', () => {
  const mat=new T.MeshStandardMaterial({color:0xd2d5da, roughness:.65, metalness:0});
  mat.userData.isDefaultClay=true;
  assert.equal(isUnassignedClay(mat),true);
  for(const change of [{color:new T.Color(0x476f68)}, {roughness:.3}, {metalness:.1},
    {vertexColors:true}, {map:new T.Texture()}, {normalMap:new T.Texture()}]) {
    assert.equal(isUnassignedClay(Object.assign(mat.clone(),change)),false);
  }
  mat.userData.shaderGraphJson={nodes:[]};
  assert.equal(isUnassignedClay(mat),false);
});

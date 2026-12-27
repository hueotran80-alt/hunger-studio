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

import * as THREE from 'three';
import { bakeGeometry } from '../cad-source.js';
import { dataBlockRegistry } from '../data-blocks.js';
import { recomputeModifiers } from '../modifiers.js';

// Derive the bake from the TRS left on the object. Applying only location or
// rotation on a scaled mesh cannot be done by composing just the checked axes.
export function commitBake(suite, targets, { location, rotation, scale, origin }) {
  const changes = [];
  for (const obj of targets) {
    if (obj.isSkinnedMesh || obj.isInstancedMesh) {
      suite._notify?.('Make a static, single mesh before baking this transform.', 'warning');
      return false;
    }
    const stack = obj.userData?.modifierStack?.length && obj.userData.baseGeometry;
    const prev = { p:obj.position.clone(), q:obj.quaternion.clone(), s:obj.scale.clone(),
      geometry:stack || obj.geometry, id:obj.userData?.dataBlockIds?.mesh };
    const next = { p:prev.p.clone(), q:prev.q.clone(), s:prev.s.clone() };
    if (origin) next.p.add(origin.clone().multiply(prev.s).applyQuaternion(prev.q));
    if (location) next.p.setScalar(0);
    if (rotation) next.q.identity();
    if (scale) next.s.setScalar(1);
    const compose = t => new THREE.Matrix4().compose(t.p,t.q,t.s);
    const remaining = compose(next);
    const current = compose(prev);
    if (!current.determinant() || !remaining.determinant()) {
      suite._notify?.('A zero scale cannot be applied.', 'warning');
      return false;
    }
    if (remaining.equals(current)) continue;
    const mat = remaining.invert().multiply(current);
    next.geometry = bakeGeometry(prev.geometry, mat);
    const children = obj.children.filter(c => !c.userData?.isHelper && !c.userData?.isSystemObject);
    prev.children = children.map(c => { c.updateMatrix(); return [c,c.matrix.clone()]; });
    next.children = prev.children.map(([c,m]) => [c,mat.clone().multiply(m)]);
    changes.push({ obj, stack, prev, next });
  }
  if (!changes.length) return true;
  function assign(key) {
    for (const change of changes) {
      const { obj, stack } = change;
      const state = change[key];
      const old = obj.userData.dataBlockIds?.mesh;
      if (old) dataBlockRegistry.get('meshes',old)?.users.delete(obj.uuid);
      obj.position.copy(state.p);
      obj.quaternion.copy(state.q);
      obj.scale.copy(state.s);
      if (stack) obj.userData.baseGeometry = state.geometry;
      else obj.geometry = state.geometry;
      for (const [child,m] of state.children) {
        child.matrix.copy(m);
        m.decompose(child.position,child.quaternion,child.scale);
      }
      obj.updateMatrixWorld(true);
      if (stack) recomputeModifiers(obj);
      obj.userData.dataBlockIds = { ...obj.userData.dataBlockIds, mesh:state.id };
      state.id = dataBlockRegistry.ensureMeshBlock(obj).id;
      if (obj.userData.showWireframeOverlay || suite.wireframeOverlayEnabled) suite._setMeshWireframeOverlay(obj,true);
    }
    suite.engine?.updateSelectionHelper?.();
    globalThis.window?.inspector?.updateTransformFields?.();
    suite._syncNPanelFields?.();
    suite.sceneManager?.requestRender?.();
  }
  const name = origin ? 'Set Origin' : 'Apply Transforms (Ctrl+A)';
  const command = { name, description:name, execute:() => assign('next'), undo:() => assign('prev') };
  command.execute();
  const sm = suite.sceneManager;
  if (sm.recordExecutedCommand) sm.recordExecutedCommand(command);
  else if (sm.undoStack) {
    sm.undoStack.push(command);
    if (sm.redoStack) sm.redoStack.length = 0;
  }
  return true;
}

// Three's node renderer consults LightShadow.autoUpdate per light. Reuse
// only the studio key's depth during a camera gesture, never during capture.
// A scene edit can occur without an event (scripts, LOD, parent transforms).
export class OrbitShadows {
  constructor() {
    this.previous = [];
    this.next = [];
  }

  invalidate() {
    this.previous.length = this.next.length = 0;
  }

  reusable(scene, camera, light) {
    const values = this.next;
    values.length = 0;
    const shadow = light.shadow;
    const c = shadow.camera;
    values.push(light, camera.layers.mask, shadow.map, shadow.mapSize.x, shadow.mapSize.y,
      c.left, c.right, c.top, c.bottom, c.near, c.far, c.zoom, light.layers.mask);
    light.target.updateWorldMatrix(true, false);
    values.push(...light.target.matrixWorld.elements);
    let safe = true, found = false;
    scene.updateMatrixWorld();
    scene.traverseVisible(o => {
      if (o === light) {
        found = true;
        values.push(...o.matrixWorld.elements);
      }
      if (!safe || !o.castShadow || o.isLight) return;
      const g = o.geometry, m = o.material;
      if (!o.isMesh || !g || !m || Array.isArray(m) || o.isSkinnedMesh || o.isBatchedMesh || o.isInstancedMesh ||
          o.morphTargetInfluences || o.customDepthMaterial || o.customShadowMaterial ||
          m.isShaderMaterial || m.isNodeMaterial || m.displacementMap || m.alphaTest ||
          m.alphaMap || m.transparent || m.clippingPlanes || m.shadowNode || m.positionNode) {
        safe = false;
        return;
      }
      const pos = g.attributes.position;
      values.push(o, ...o.matrixWorld.elements, o.layers.mask, g, g.drawRange.start, g.drawRange.count,
        pos, pos?.data?.version ?? pos?.version, g.index, g.index?.version,
        m, m.version, m.visible, m.side, m.shadowSide);
    });
    if (!found || !safe) {
      this.invalidate();
      return false;
    }
    const prev = this.previous;
    this.previous = values;
    this.next = prev;
    return shadow.map && values.length === prev.length && values.every((v,i) => v === prev[i]);
  }

  render(engine, moving, draw) {
    const light = engine.lights?.keyLight;
    const shadow = light?.shadow;
    if (engine.scene.overrideMaterial || !engine.viewportGovernor?.isNavigating || moving || engine._renderOverrideSize ||
        !engine.renderer.backend?.isWebGPUBackend || !light?.castShadow || !shadow?.autoUpdate ||
        !engine.renderer.shadowMap.enabled) {
      this.invalidate();
      return draw();
    }
    const reuse = this.reusable(engine.scene, engine.camera, light);
    if (reuse) shadow.autoUpdate = false;
    try {
      return draw();
    } catch (e) {
      this.invalidate();
      throw e;
    } finally {
      if (reuse) shadow.autoUpdate = true;
    }
  }
}

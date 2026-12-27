import { Object3D } from 'three';
import { customShadow } from './glass-shadow.js';

const defaults = Object3D.prototype;
const version = attr => attr?.data?.version ?? attr?.version;

// Snapshot only inputs to the point light's six depth passes. Three has
// already updated the world matrices here. View transforms are intentionally
// absent: the cube is light-relative, though the viewer's layer mask matters.
export class PointShadowState {
  previous = [];
  next = [];
  target = null;
  invalidate = () => { this.previous.length = this.next.length = 0; };

  dispose() {
    this.target?.removeEventListener('dispose', this.invalidate);
    this.target = null;
    this.invalidate();
  }

  reusable(frame, light, target) {
    const { scene, camera, renderer } = frame;
    const { shadow } = light;
    const c = shadow.camera;
    if (target !== this.target) {
      this.dispose();
      this.target = target;
      target.addEventListener('dispose', this.invalidate);
    }
    if (scene.overrideMaterial || renderer.clippingPlanes?.length || scene.isClippingGroup ||
        renderer.shadowMap.type === undefined || !shadow.autoUpdate ||
        renderer.backend.gl?.isContextLost?.()) {
      this.invalidate();
      return false;
    }
    const values = this.next;
    values.length = 0;
    values.push(renderer, scene, renderer.backend.device, renderer.shadowMap.type,
      renderer.shadowMap.transmitted, target.depthTexture, target.texture,
      camera.layers.mask, shadow.mapSize.x, shadow.mapSize.y, c.layers.mask,
      c.near, c.far, c.fov, c.zoom, c.aspect, ...c.projectionMatrix.elements,
      light.distance, ...light.matrixWorld.elements);
    let safe = true;
    scene.traverseVisible(o => {
      if (!safe) return;
      if (o.isClippingGroup || o.isLOD) { safe = false; return; }
      if (o.isLight || !o.castShadow) return;
      const g = o.geometry, m = o.material, pos = g?.attributes?.position;
      // Deformation, alpha masks, custom shadow code and render callbacks
      // can change depth without a transform or buffer version change.
      if (!o.isMesh || !pos || !m?.isMeshStandardMaterial || o.isSkinnedMesh ||
          o.isInstancedMesh || o.isBatchedMesh || o.morphTargetInfluences ||
          o.customDepthMaterial || o.customDistanceMaterial || o.customShadowMaterial ||
          o.onBeforeShadow !== defaults.onBeforeShadow || o.onAfterShadow !== defaults.onAfterShadow ||
          o.onBeforeRender !== defaults.onBeforeRender || o.onAfterRender !== defaults.onAfterRender ||
          m.isNodeMaterial || m.displacementMap || m.alphaMap || m.alphaTest || m.alphaHash ||
          m.clippingPlanes || m.maskNode || m.maskShadowNode || m.positionNode ||
          m.depthNode || m.castShadowPositionNode ||
          customShadow(m) || m.transmissionMap || m.thicknessMap ||
          m.map?.isVideoTexture || (m.transparent && !m.transmission)) {
        safe = false;
        return;
      }
      values.push(o, o.layers.mask, ...o.matrixWorld.elements, g, g.drawRange.start,
        g.drawRange.count, pos, version(pos), g.index, version(g.index), m, m.version,
        m.side, m.shadowSide, m.visible, m.transparent, m.opacity, m.map, m.map?.version,
        m.color.r, m.color.g, m.color.b, m.metalness, m.transmission, m.ior, m.thickness);
      if (m.map) {
        const t = m.map, uv = g.attributes[t.channel ? 'uv' + t.channel : 'uv'];
        values.push(uv, version(uv), t.channel, t.source, t.source?.version,
          t.matrixAutoUpdate, t.rotation, t.offset.x, t.offset.y, t.repeat.x, t.repeat.y,
          t.center.x, t.center.y, ...t.matrix.elements);
      }
    });
    if (!safe) {
      this.invalidate();
      return false;
    }
    const old = this.previous;
    this.previous = values;
    this.next = old;
    const same = !shadow.needsUpdate && shadow.map === target && old.length === values.length &&
      values.every((value,i) => value === old[i]);
    old.length = 0;
    return same;
  }
}

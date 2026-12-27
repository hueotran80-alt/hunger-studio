/**
 * WebGPURenderer TSL post-processing backend for PostProcessingManager.
 * File: js/render/post-processing-tsl.js
 */
import { NodeMaterial, NodeUpdateType, QuadMesh, RenderPipeline } from 'three/webgpu';
import { pass, vec4, float, uniform, mix, viewportOpaqueMipTexture } from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js';
import { computeBloom } from './compute-bloom.js';

const opaqueFrame = viewportOpaqueMipTexture();

// Studio should bloom highlights, not the diffuse white of a wall.
// Keep the same scene-linear threshold in the legacy composer and TSL.
export const STUDIO_BLOOM = Object.freeze({ enabled: true, strength: 0.08, radius: 0.22, threshold: 1.2 });

export class TSLPostPipeline {
  constructor({ renderer, scene, camera, settings, suppressDof = false }) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.settings = settings;
    this.suppressDof = Boolean(suppressDof);
    // Submit the final quad through the same output buffer as later overlays.
    // RenderPipeline writes straight to the canvas. The next view-helper pass
    // would resolve Three's older intermediate color buffer over that image.
    this.quad = new QuadMesh(new NodeMaterial());
    this.quad.material.depthTest = this.quad.material.depthWrite = false;
    this.scenePass = null;
    this.aoNode = null;
    this.bloomNode = null;
    this.dofNode = null;
    this.uAoBlend = uniform(settings?.ao?.scale ?? 1.0);
    this.uDofFocus = uniform(settings?.dof?.focus ?? 5.0);
    this.uDofFocalLen = uniform(1.0);
    this.uDofBokehScale = uniform(1.5);
    this._graphSig = '';
    this._aoSamples = 8;
    this.syncGraph();
  }

  _buildGraphSignature(samples) {
    const aoOn = Boolean(this.settings?.ao?.enabled);
    const bloomOn = Boolean(this.settings?.bloom?.enabled);
    const dofOn = Boolean(this.settings?.dof?.enabled && !this.suppressDof && !this.camera?.isOrthographicCamera);
    return `${this.scene?.id}|${this.camera?.id}|${aoOn ? 1 : 0}:${samples}|${bloomOn ? 1 : 0}|${dofOn ? 1 : 0}`;
  }

  syncUniforms(aoSamples = this._aoSamples) {
    this._aoSamples = aoSamples;
    const s = this.settings;
    if (this.aoNode) {
      this.aoNode.radius.value = s.ao.radius ?? 0.25;
      this.aoNode.thickness.value = s.ao.thickness ?? 1.0;
      this.aoNode.scale.value = s.ao.scale ?? 1.0;
      if (this.aoNode.samples) this.aoNode.samples.value = aoSamples;
      this.uAoBlend.value = Math.max(0, Math.min(1, s.ao.scale ?? 1.0));
    }
    if (this.bloomNode) {
      this.bloomNode.strength.value = s.bloom.strength ?? STUDIO_BLOOM.strength;
      this.bloomNode.radius.value = s.bloom.radius ?? STUDIO_BLOOM.radius;
      this.bloomNode.threshold.value = s.bloom.threshold ?? STUDIO_BLOOM.threshold;
    }
    if (this.dofNode) {
      this.uDofFocus.value = Math.max(0.01, s.dof.focus ?? 5.0);
      const ap = Number(s.dof.aperture) || 0.0012;
      this.uDofFocalLen.value = Math.max(0.25, Math.min(4.0, (0.002 / Math.max(0.0001, ap))));
      this.uDofBokehScale.value = Math.max(0.5, Math.min(6.0, ap * 1200));
    }
  }

  _disposeNodes() {
    this.direct?.dispose();
    this.direct = null;
    try { this.aoNode?.dispose?.(); } catch (_) {}
    try { this.bloomNode?.dispose?.(); } catch (_) {}
    try { this.dofNode?.dispose?.(); } catch (_) {}
    // Three caches the opaque mip chain for refraction per target, outside
    // the scene pass attachments. Release only this graph's copy.
    const target = this.scenePass?.renderTarget;
    if (target) opaqueFrame.getTextureForReference(target).dispose();
    try { this.scenePass?.dispose?.(); } catch (_) {}
    this.aoNode = null;
    this.bloomNode = null;
    this.dofNode = null;
    this.scenePass = null;
  }

  syncGraph(aoSamples = this._aoSamples) {
    if (!this.renderer || !this.scene || !this.camera) return;
    this._aoSamples = aoSamples;
    const sig = this._buildGraphSignature(aoSamples);
    if (sig === this._graphSig && this.scenePass) {
      this.syncUniforms(aoSamples);
      return;
    }
    this._disposeNodes();
    this._graphSig = sig;

    const s = this.settings;
    const scenePass = pass(this.scene, this.camera);
    this.scenePass = scenePass;
    let current = scenePass.getTextureNode('output');

    if (s.ao.enabled) {
      const aoNode = ao(scenePass.getTextureNode('depth'), null, this.camera);
      this.aoNode = aoNode;
      const aoOcc = mix(float(1.0), aoNode.getTextureNode().r, this.uAoBlend);
      current = vec4(current.rgb.mul(aoOcc), current.a);
    }

    const dofOn = Boolean(s.dof.enabled && !this.suppressDof && !this.camera?.isOrthographicCamera);
    if (dofOn) {
      this.dofNode = dof(current, scenePass.getViewZNode(), this.uDofFocus, this.uDofFocalLen, this.uDofBokehScale);
      current = this.dofNode;
    }

    if (s.bloom.enabled) {
      const factory = this.renderer.backend?.isWebGPUBackend ? computeBloom : bloom;
      this.bloomNode = factory(current,
        s.bloom.strength ?? STUDIO_BLOOM.strength,
        s.bloom.radius ?? STUDIO_BLOOM.radius,
        s.bloom.threshold ?? STUDIO_BLOOM.threshold);
      current = vec4(current.rgb.add(this.bloomNode.rgb), current.a);
    }

    // A still and the restored viewport can share a RAF. RENDER alone also
    // repeats the scene from inside AO and Bloom with their temporary clear
    // colors. Update each dependency once per top-level composition.
    for (const node of [scenePass, this.aoNode, this.bloomNode, this.dofNode]) {
      if (!node) continue;
      node.updateBeforeType = NodeUpdateType.RENDER;
      const update = node.updateBefore.bind(node);
      let lastDraw;
      node.updateBefore = frame => {
        if (this._draw && lastDraw === this._draw) return;
        lastDraw = this._draw;
        return update(frame);
      };
    }
    this.quad.material.fragmentNode = current;
    this.quad.material.needsUpdate = true;
    this.syncUniforms(aoSamples);
  }

  render(finalOutput = false) {
    if (!this.renderer?._initialized) return;
    this.syncGraph(this._aoSamples);
    // This is the full color pass. Depth-only exclusions would hide the
    // Scene_Collection parent and leave the previous frame in the target.
    const r = this.renderer;
    const { autoClear, toneMapping, outputColorSpace } = r;
    try {
      this._draw = {};
      r.autoClear = true;
      if (finalOutput && r.backend?.isWebGPUBackend && !r.getRenderTarget() &&
          !r.getOutputRenderTarget() && !r.getScissorTest() && !r.xr.enabled) {
        // No later overlays. Fuse the scene-linear composite and the display
        // transform in one draw, keeping the same exposure and output space.
        this.direct ??= new RenderPipeline(r, this.quad.material.fragmentNode);
        this.direct.render();
      } else this.quad.render(r);
    } finally {
      this._draw = null;
      r.autoClear = autoClear;
      r.toneMapping = toneMapping;
      r.outputColorSpace = outputColorSpace;
    }
  }

  renderToViewport(vx, vy, vw, vh) {
    if (!this.renderer?._initialized) return;
    const prevScissor = this.renderer.getScissorTest?.() ?? false;
    try {
      this.renderer.setViewport(vx, vy, vw, vh);
      this.renderer.setScissor(vx, vy, vw, vh);
      this.renderer.setScissorTest(true);
      this.render();
    } finally {
      this.renderer.setScissorTest(prevScissor);
    }
  }

  dispose() {
    this._disposeNodes();
    this.quad?.material.dispose();
    this.quad = null;
    this._graphSig = '';
  }
}

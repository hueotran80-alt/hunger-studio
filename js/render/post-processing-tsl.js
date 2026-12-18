/**
 * WebGPURenderer TSL RenderPipeline backend for PostProcessingManager.
 * File: js/render/post-processing-tsl.js
 */
import { RenderPipeline } from 'three/webgpu';
import { pass, vec4, float, uniform, mix } from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js';

export class TSLPostPipeline {
  constructor({ renderer, scene, camera, settings, suppressDof = false, excludeFn = null }) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.settings = settings;
    this.suppressDof = Boolean(suppressDof);
    this._excludeFn = excludeFn;
    this.pipeline = new RenderPipeline(renderer);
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
      this.bloomNode.strength.value = s.bloom.strength ?? 0.35;
      this.bloomNode.radius.value = s.bloom.radius ?? 0.4;
      this.bloomNode.threshold.value = s.bloom.threshold ?? 0.85;
    }
    if (this.dofNode) {
      this.uDofFocus.value = Math.max(0.01, s.dof.focus ?? 5.0);
      const ap = Number(s.dof.aperture) || 0.0012;
      this.uDofFocalLen.value = Math.max(0.25, Math.min(4.0, (0.002 / Math.max(0.0001, ap))));
      this.uDofBokehScale.value = Math.max(0.5, Math.min(6.0, ap * 1200));
    }
  }

  _disposeNodes() {
    try { this.aoNode?.dispose?.(); } catch (_) {}
    try { this.bloomNode?.dispose?.(); } catch (_) {}
    try { this.dofNode?.dispose?.(); } catch (_) {}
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
      this.bloomNode = bloom(current, s.bloom.strength ?? 0.35, s.bloom.radius ?? 0.4, s.bloom.threshold ?? 0.85);
      current = vec4(current.rgb.add(this.bloomNode.rgb), current.a);
    }

    this.pipeline.outputNode = current;
    this.pipeline.needsUpdate = true;
    this.syncUniforms(aoSamples);
  }

  render() {
    if (!this.renderer?._initialized) return;
    this.syncGraph(this._aoSamples);
    const exec = () => this.pipeline.render();
    if (typeof this._excludeFn === 'function') this._excludeFn(exec);
    else exec();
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
    try { this.pipeline?.dispose?.(); } catch (_) {}
    this.pipeline = null;
    this._graphSig = '';
  }
}

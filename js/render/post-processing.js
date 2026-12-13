/**
 * Web Blender Studio - Post-Processing Pipeline
 * High-fidelity post-processing using EffectComposer, RenderPass, GTAOPass,
 * UnrealBloomPass, BokehPass (DOF), and OutputPass (AgX / ACESFilmic tone mapping).
 * File: js/render/post-processing.js
 */

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { BokehPass } from 'three/addons/postprocessing/BokehPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { TSLPostPipeline } from './post-processing-tsl.js';
import { CameraManager } from '../core/camera-manager.js';

export const POST_PRESETS = {
  FAST: 'fast',
  STUDIO: 'studio',
  CINEMATIC: 'cinematic',
};

export class PostProcessingManager {
  /**
   * @param {Object} options
   * @param {THREE.WebGLRenderer} options.renderer
   * @param {THREE.Scene} options.scene
   * @param {THREE.Camera} options.camera
   * @param {number} [options.width]
   * @param {number} [options.height]
   * @param {string} [options.preset='studio']
   */
  constructor(options = {}) {
    this.renderer = options.renderer;
    this.scene = options.scene;
    this.camera = options.camera;

    this.width = options.width || (this.renderer?.domElement?.clientWidth || 800);
    this.height = options.height || (this.renderer?.domElement?.clientHeight || 600);
    this.pixelRatio = options.pixelRatio || (this.renderer?.getPixelRatio?.() || 1);

    this.currentPreset = options.preset || POST_PRESETS.STUDIO;
    this.enabled = this.currentPreset !== POST_PRESETS.FAST;

    // Settings for passes
    this.settings = {
      ao: {
        enabled: true,
        radius: 0.25,
        distanceExponent: 1.0,
        thickness: 1.0,
        scale: 1.0,
      },
      bloom: {
        enabled: true,
        strength: 0.35,
        radius: 0.4,
        threshold: 0.85,
      },
      dof: {
        enabled: false,
        focus: 5.0,
        aperture: 0.025,
        maxblur: 0.01,
      },
      toneMapping: {
        enabled: true,
      },
    };

    this.composer = null;
    this.renderPass = null;
    this.gtaoPass = null;
    this.bloomPass = null;
    this.bokehPass = null;
    this.outputPass = null;
    this._suppressDof = false;
    this._tslPipeline = null;

    if (this.enabled && this.renderer && this.scene && this.camera) {
      this.initComposer();
    }
  }

  _isWebGPU() {
    return Boolean(this.renderer?.isWebGPURenderer);
  }

  _ensureTslPipeline() {
    if (!this._isWebGPU() || !this.renderer?._initialized || !this.scene || !this.camera) return null;
    if (!this._tslPipeline) {
      this._tslPipeline = new TSLPostPipeline({
        renderer: this.renderer,
        scene: this.scene,
        camera: this.camera,
        settings: this.settings,
        suppressDof: this._suppressDof,
        excludeFn: (fn) => this._withDepthOnlyExclusions(fn, { keepSkyDome: true }),
      });
    }
    return this._tslPipeline;
  }

  /**
   * Initializes or re-initializes the RenderPipeline (WebGPU) or EffectComposer (WebGL).
   */
  initComposer() {
    this.dispose();

    if (this._isWebGPU()) {
      this._ensureTslPipeline()?.syncGraph(this.currentPreset === POST_PRESETS.CINEMATIC ? 16 : 8);
      return;
    }

    const w = Math.max(1, Math.floor(this.width));
    const h = Math.max(1, Math.floor(this.height));
    const dpr = Number(this.pixelRatio) || 1;
    const physW = Math.max(1, Math.floor(w * dpr));
    const physH = Math.max(1, Math.floor(h * dpr));

    // RenderTarget with HalfFloat HDR precision + WebGL2 MSAA before tonemapping.
    // Allocate directly at physical (w*dpr, h*dpr) and assign logical _width/_height/_pixelRatio
    // so EffectComposer never double-multiplies DPR or redundantly resizes targets on init.
    const isWebGL2 = Boolean(this.renderer?.capabilities?.isWebGL2);
    const renderTarget = new THREE.WebGLRenderTarget(physW, physH, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      colorSpace: THREE.LinearSRGBColorSpace,
      depthBuffer: true,
      stencilBuffer: false,
      samples: isWebGL2 ? 4 : 0,
    });
    renderTarget.texture.name = 'PostProcessing.RT';

    this.composer = new EffectComposer(this.renderer, renderTarget);
    this.composer._width = w;
    this.composer._height = h;
    this.composer._pixelRatio = dpr;
    this._composerW = w;
    this._composerH = h;
    this._composerDpr = dpr;
    this._paneMaxW = 0;
    this._paneMaxH = 0;

    // 1. Scene Render Pass
    this.renderPass = new RenderPass(this.scene, this.camera);
    this.composer.addPass(this.renderPass);

    // 2. Ground Truth Ambient Occlusion (GTAO) Pass
    try {
      this.gtaoPass = new GTAOPass(this.scene, this.camera, physW, physH);
      this.gtaoPass.enabled = this.settings.ao.enabled;
      this.gtaoPass.output = GTAOPass.OUTPUT.Default;
      this.gtaoPass.blendIntensity = this.settings.ao.scale;
      this.gtaoPass.updateGtaoMaterial?.({
        radius: this.settings.ao.radius,
        distanceExponent: this.settings.ao.distanceExponent,
        thickness: this.settings.ao.thickness,
        scale: this.settings.ao.scale,
        samples: this.currentPreset === POST_PRESETS.CINEMATIC ? 16 : 8,
      });
      const overrideKey = typeof this.gtaoPass._renderOverride === 'function'
        ? '_renderOverride'
        : (typeof this.gtaoPass.renderOverride === 'function' ? 'renderOverride' : null);
      if (overrideKey) {
        const origRenderOverride = this.gtaoPass[overrideKey].bind(this.gtaoPass);
        this.gtaoPass[overrideKey] = (...args) => this._withDepthOnlyExclusions(() => origRenderOverride(...args));
      }
      this.composer.addPass(this.gtaoPass);
    } catch (err) {
      console.warn('[PostProcessing] GTAOPass could not be initialized, skipping AO:', err);
      this.gtaoPass = null;
    }

    // 3. Unreal Bloom Pass
    try {
      const bloomRes = new THREE.Vector2(physW, physH);
      this.bloomPass = new UnrealBloomPass(
        bloomRes,
        this.settings.bloom.strength,
        this.settings.bloom.radius,
        this.settings.bloom.threshold
      );
      this.bloomPass.enabled = this.settings.bloom.enabled;
      if (this.bloomPass.blendMaterial) {
        this.bloomPass.blendMaterial.blending = THREE.CustomBlending;
        this.bloomPass.blendMaterial.blendEquation = THREE.AddEquation;
        this.bloomPass.blendMaterial.blendSrc = THREE.SrcAlphaFactor;
        this.bloomPass.blendMaterial.blendDst = THREE.OneFactor;
        this.bloomPass.blendMaterial.blendEquationAlpha = THREE.AddEquation;
        this.bloomPass.blendMaterial.blendSrcAlpha = THREE.ZeroFactor;
        this.bloomPass.blendMaterial.blendDstAlpha = THREE.OneFactor;
      }
      this.composer.addPass(this.bloomPass);
    } catch (err) {
      console.warn('[PostProcessing] UnrealBloomPass could not be initialized:', err);
      this.bloomPass = null;
    }

    // 4. Depth of Field (BokehPass)
    try {
      this.bokehPass = new BokehPass(this.scene, this.camera, {
        focus: this.settings.dof.focus,
        aperture: this.settings.dof.aperture,
        maxblur: this.settings.dof.maxblur,
      });
      this.bokehPass.enabled = this.settings.dof.enabled;
      if (typeof this.bokehPass.render === 'function') {
        const origBokehRender = this.bokehPass.render.bind(this.bokehPass);
        this.bokehPass.render = (...args) => this._withDepthOnlyExclusions(() => origBokehRender(...args));
      }
      this.composer.addPass(this.bokehPass);
    } catch (err) {
      console.warn('[PostProcessing] BokehPass could not be initialized:', err);
      this.bokehPass = null;
    }

    // 5. Output Pass (AgX / Tone Mapping & Color Space Transfer)
    try {
      this.outputPass = new OutputPass();
      this.composer.addPass(this.outputPass);
    } catch (err) {
      console.warn('[PostProcessing] OutputPass could not be initialized:', err);
      this.outputPass = null;
    }

    this.applyPreset(this.currentPreset);
  }

  _withDepthOnlyExclusions(fn, { keepSkyDome = false } = {}) {
    const hidden = [];
    const sc = this.scene;
    if (sc && typeof sc.traverse === 'function') {
      sc.traverse((obj) => {
        if (!obj || !obj.visible) return;
        const ud = obj.userData || {};
        const exclude =
          ud.isShadowCatcher ||
          (ud.isSystemObject && !ud.isRenderableStage) ||
          ud.isHelper ||
          ud.isGizmo ||
          ud.isLightHelper ||
          ud.isCameraPart ||
          obj.isTransformControls ||
          obj.isTransformControlsRoot ||
          obj.type === 'TransformControlsGizmo' ||
          obj.type === 'TransformControlsPlane' ||
          /Helper$/.test(obj.type || '') ||
          (!keepSkyDome && obj.name === 'Procedural_Sky_Dome');
        if (exclude) {
          obj.visible = false;
          hidden.push(obj);
        }
      });
    }
    try {
      return fn();
    } finally {
      for (let i = 0; i < hidden.length; i++) {
        hidden[i].visible = true;
      }
    }
  }

  setDofSuppressed(suppressed) {
    this._suppressDof = Boolean(suppressed);
    if (this._tslPipeline) this._tslPipeline.suppressDof = this._suppressDof;
    if (this._suppressDof && this.bokehPass) {
      this.bokehPass.enabled = false;
    } else if (!this._suppressDof) {
      this._syncDofWithCamera();
    }
    this._tslPipeline?.syncGraph();
  }

  _syncDofWithCamera(camera = this.camera) {
    if (!camera) return;
    if (this._suppressDof || camera.isOrthographicCamera) {
      this.settings.dof.enabled = false;
      if (this.bokehPass) this.bokehPass.enabled = false;
      return;
    }
    const ud = camera.userData;
    if (ud?.isCameraData && ud.dofEnabled === false) {
      this.settings.dof.enabled = false;
      if (this.bokehPass) this.bokehPass.enabled = false;
      return;
    }
    if (ud?.isCameraData && ud.dofEnabled && ud.apertureFstop > 0) {
      const focus = Math.max(0.01, Number(ud.focusDistance) || 5.0);
      const aperture = CameraManager.computeBokehPassAperture(ud.focalLengthMm, ud.apertureFstop, focus);
      this.settings.dof.focus = focus;
      this.settings.dof.aperture = aperture;
      this.settings.dof.enabled = true;
    } else if (this.currentPreset === POST_PRESETS.CINEMATIC) {
      this.settings.dof.enabled = true;
      if (!ud?.isCameraData || !(ud.apertureFstop > 0)) {
        this.settings.dof.aperture = 0.0012;
      }
    } else {
      this.settings.dof.enabled = false;
    }
    if (this.bokehPass) {
      this.bokehPass.enabled = Boolean(this.settings.dof.enabled);
      if (this.bokehPass.uniforms?.focus) this.bokehPass.uniforms.focus.value = this.settings.dof.focus;
      if (this.bokehPass.uniforms?.aperture) this.bokehPass.uniforms.aperture.value = this.settings.dof.aperture;
    }
  }

  /**
   * Switches look-dev preset: 'fast', 'studio', or 'cinematic'.
   * @param {string} preset
   */
  applyPreset(preset) {
    this.currentPreset = preset;

    switch (preset) {
      case POST_PRESETS.FAST:
        this.enabled = false;
        // Release heavy HDR MSAA / GTAO / Bloom / Bokeh render targets immediately in FAST mode
        this.dispose();
        break;

      case POST_PRESETS.CINEMATIC:
        this.enabled = true;
        if (this._isWebGPU()) {
          this.settings.ao.enabled = true;
          this.settings.ao.scale = 1.35;
          this.settings.bloom.enabled = true;
          this.settings.bloom.strength = 0.55;
          this.settings.bloom.radius = 0.5;
          this.settings.bloom.threshold = 0.8;
          this._syncDofWithCamera(this.camera);
          this._ensureTslPipeline()?.syncGraph(16);
          return;
        }
        if (!this.composer && this.renderer && this.scene && this.camera) {
          this.initComposer();
          return;
        }
        this.settings.ao.enabled = true;
        this.settings.ao.scale = 1.35;
        this.settings.bloom.enabled = true;
        this.settings.bloom.strength = 0.55;
        this.settings.bloom.radius = 0.5;
        this.settings.bloom.threshold = 0.8;
        this._syncDofWithCamera(this.camera);

        if (this.gtaoPass) {
          this.gtaoPass.enabled = true;
          this.gtaoPass.blendIntensity = this.settings.ao.scale;
          this.gtaoPass.updateGtaoMaterial?.({
            radius: this.settings.ao.radius,
            distanceExponent: this.settings.ao.distanceExponent,
            thickness: this.settings.ao.thickness,
            scale: this.settings.ao.scale,
            samples: 16,
          });
        }
        if (this.bloomPass) {
          this.bloomPass.enabled = true;
          this.bloomPass.strength = this.settings.bloom.strength;
          this.bloomPass.radius = this.settings.bloom.radius;
          this.bloomPass.threshold = this.settings.bloom.threshold;
        }
        break;

      case POST_PRESETS.STUDIO:
      default:
        this.enabled = true;
        if (this._isWebGPU()) {
          this.settings.ao.enabled = true;
          this.settings.ao.scale = 1.0;
          this.settings.bloom.enabled = true;
          this.settings.bloom.strength = 0.35;
          this.settings.bloom.radius = 0.4;
          this.settings.bloom.threshold = 0.85;
          this._syncDofWithCamera(this.camera);
          this._ensureTslPipeline()?.syncGraph(8);
          return;
        }
        if (!this.composer && this.renderer && this.scene && this.camera) {
          this.initComposer();
          return;
        }
        this.settings.ao.enabled = true;
        this.settings.ao.scale = 1.0;
        this.settings.bloom.enabled = true;
        this.settings.bloom.strength = 0.35;
        this.settings.bloom.radius = 0.4;
        this.settings.bloom.threshold = 0.85;
        this._syncDofWithCamera(this.camera);

        if (this.gtaoPass) {
          this.gtaoPass.enabled = true;
          this.gtaoPass.blendIntensity = this.settings.ao.scale;
          this.gtaoPass.updateGtaoMaterial?.({
            radius: this.settings.ao.radius,
            distanceExponent: this.settings.ao.distanceExponent,
            thickness: this.settings.ao.thickness,
            scale: this.settings.ao.scale,
            samples: 8,
          });
        }
        if (this.bloomPass) {
          this.bloomPass.enabled = true;
          this.bloomPass.strength = this.settings.bloom.strength;
          this.bloomPass.radius = this.settings.bloom.radius;
          this.bloomPass.threshold = this.settings.bloom.threshold;
        }
        break;
    }
  }

  /**
   * Updates camera and scene references (e.g. after camera switch).
   * @param {THREE.Camera} camera
   * @param {THREE.Scene} [scene]
   */
  updateCameraAndScene(camera, scene) {
    this.camera = camera;
    if (scene) this.scene = scene;
    if (this._tslPipeline) {
      this._tslPipeline.camera = camera;
      if (scene) this._tslPipeline.scene = scene;
      this._syncDofWithCamera(camera);
      this._tslPipeline.syncGraph();
      return;
    }

    if (this.renderPass) {
      this.renderPass.camera = camera;
      if (scene) this.renderPass.scene = scene;
    }
    if (this.gtaoPass) {
      this.gtaoPass.camera = camera;
      if (scene) this.gtaoPass.scene = scene;
    }
    if (this.bokehPass) {
      this.bokehPass.camera = camera;
      if (scene) this.bokehPass.scene = scene;
    }
    this._syncDofWithCamera(camera);
  }

  _syncComposerSize(targetW, targetH, targetDpr = this.pixelRatio) {
    if (!this.composer) return;
    const w = Math.max(1, Math.floor(targetW));
    const h = Math.max(1, Math.floor(targetH));
    const dpr = Number(targetDpr) || 1;
    if (this._composerW === w && this._composerH === h && this._composerDpr === dpr) {
      return;
    }
    // Avoid double-resizing: setPixelRatio internally calls setSize(_width, _height), so update
    // _width/_height first when DPR changes, or call setSize alone when only dimensions changed.
    if (this._composerDpr !== dpr) {
      this.composer._width = w;
      this.composer._height = h;
      this.composer.setPixelRatio(dpr);
    } else {
      this.composer.setSize(w, h);
    }
    this._composerW = w;
    this._composerH = h;
    this._composerDpr = dpr;
  }

  /**
   * Sets canvas/viewport dimensions.
   * @param {number} width
   * @param {number} height
   * @param {number} [pixelRatio]
   */
  setSize(width, height, pixelRatio) {
    const w = Math.max(1, Math.floor(Number(width) || 1));
    const h = Math.max(1, Math.floor(Number(height) || 1));
    this.width = w;
    this.height = h;
    if (pixelRatio !== undefined) this.pixelRatio = pixelRatio;
    this._paneMaxW = 0;
    this._paneMaxH = 0;
    this._syncComposerSize(w, h, this.pixelRatio);
  }

  /**
   * Configures parameters of specific passes.
   * @param {Object} options
   */
  configurePasses(options = {}) {
    if (options.ao) {
      Object.assign(this.settings.ao, options.ao);
      if (this.gtaoPass) {
        if (options.ao.enabled !== undefined) this.gtaoPass.enabled = options.ao.enabled;
        if (options.ao.scale !== undefined) {
          this.gtaoPass.blendIntensity = options.ao.scale;
        }
        const gtaoParams = {};
        if (options.ao.radius !== undefined) gtaoParams.radius = options.ao.radius;
        if (options.ao.distanceExponent !== undefined) gtaoParams.distanceExponent = options.ao.distanceExponent;
        if (options.ao.thickness !== undefined) gtaoParams.thickness = options.ao.thickness;
        if (options.ao.distanceFallOff !== undefined) gtaoParams.distanceFallOff = options.ao.distanceFallOff;
        if (options.ao.scale !== undefined) gtaoParams.scale = options.ao.scale;
        if (options.ao.samples !== undefined) gtaoParams.samples = options.ao.samples;
        if (Object.keys(gtaoParams).length > 0) {
          this.gtaoPass.updateGtaoMaterial?.(gtaoParams);
        }
      }
    }

    if (options.bloom) {
      Object.assign(this.settings.bloom, options.bloom);
      if (this.bloomPass) {
        if (options.bloom.enabled !== undefined) this.bloomPass.enabled = options.bloom.enabled;
        if (options.bloom.strength !== undefined) this.bloomPass.strength = options.bloom.strength;
        if (options.bloom.radius !== undefined) this.bloomPass.radius = options.bloom.radius;
        if (options.bloom.threshold !== undefined) this.bloomPass.threshold = options.bloom.threshold;
      }
    }

    if (options.dof) {
      Object.assign(this.settings.dof, options.dof);
      if (this.bokehPass) {
        if (options.dof.enabled !== undefined) this.bokehPass.enabled = options.dof.enabled;
        if (options.dof.focus !== undefined && this.bokehPass.uniforms.focus) {
          this.bokehPass.uniforms.focus.value = options.dof.focus;
        }
        if (options.dof.aperture !== undefined && this.bokehPass.uniforms.aperture) {
          this.bokehPass.uniforms.aperture.value = options.dof.aperture;
        }
        if (options.dof.maxblur !== undefined && this.bokehPass.uniforms.maxblur) {
          this.bokehPass.uniforms.maxblur.value = options.dof.maxblur;
        }
      }
    }
    this._tslPipeline?.syncGraph(options.ao?.samples);
  }

  /**
   * Renders post-processing into a specific viewport/scissor rect without reallocating composer targets.
   */
  renderToViewport(vx, vy, vw, vh, deltaTime = 0.016) {
    if (this._isWebGPU()) {
      const pipe = this.enabled ? this._ensureTslPipeline() : null;
      if (pipe) {
        pipe.renderToViewport(vx, vy, vw, vh);
      } else if (this.renderer?._initialized) {
        this.renderer.setRenderTarget(null);
        this.renderer.setViewport(vx, vy, vw, vh);
        this.renderer.setScissor(vx, vy, vw, vh);
        this.renderer.setScissorTest(true);
        this.renderer.clear(true, true, true);
        this.renderer.render(this.scene, this.camera);
      }
      return;
    }
    if (!this.enabled || !this.composer) {
      this.renderer.setRenderTarget(null);
      this.renderer.setViewport(vx, vy, vw, vh);
      this.renderer.setScissor(vx, vy, vw, vh);
      this.renderer.setScissorTest(true);
      this.renderer.clear(true, true, true);
      this.renderer.render(this.scene, this.camera);
      return;
    }

    const renderer = this.renderer;
    const prevAutoClear = renderer.autoClear;
    const prevScissorTest = renderer.getScissorTest?.() ?? false;
    const prevRenderTarget = renderer.getRenderTarget?.() ?? null;
    const prevToScreen = this.composer.renderToScreen;
    try {
      const paneW = Math.max(1, Math.floor(vw));
      const paneH = Math.max(1, Math.floor(vh));
      // Grow-only high-water mark across multi-view panes so uneven split/quad panes
      // never oscillate composer render-target dimensions back and forth every frame!
      const targetW = Math.min(this.width, Math.max(this._paneMaxW || 0, paneW));
      const targetH = Math.min(this.height, Math.max(this._paneMaxH || 0, paneH));
      this._paneMaxW = targetW;
      this._paneMaxH = targetH;
      this._syncComposerSize(targetW, targetH, this.pixelRatio);
      if (this.bokehPass?.uniforms?.aspect) {
        this.bokehPass.uniforms.aspect.value = paneW / paneH;
      }
      renderer.setScissorTest(false);
      renderer.autoClear = true;
      this.composer.renderToScreen = false;
      this.composer.render(deltaTime);

      if (!this._blitQuad) {
        this._blitMat = new THREE.ShaderMaterial({
          uniforms: { tDiffuse: { value: null } },
          vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
          fragmentShader: 'uniform sampler2D tDiffuse; varying vec2 vUv; void main() { gl_FragColor = texture2D(tDiffuse, vUv); }',
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
        });
        const quadGeo = new THREE.PlaneGeometry(2, 2);
        const quadMesh = new THREE.Mesh(quadGeo, this._blitMat);
        quadMesh.frustumCulled = false;
        this._blitScene = new THREE.Scene();
        this._blitScene.add(quadMesh);
        this._blitCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
        this._blitQuad = quadMesh;
      }

      this._blitMat.uniforms.tDiffuse.value = this.composer.readBuffer.texture;
      renderer.setRenderTarget(null);
      renderer.autoClear = false;
      renderer.setViewport(vx, vy, vw, vh);
      renderer.setScissor(vx, vy, vw, vh);
      renderer.setScissorTest(true);
      renderer.clear(true, true, true);
      renderer.render(this._blitScene, this._blitCam);
      renderer.clearDepth();
    } finally {
      this.composer.renderToScreen = prevToScreen;
      renderer.setRenderTarget(prevRenderTarget);
      renderer.autoClear = prevAutoClear;
      renderer.setScissorTest(prevScissorTest);
    }
  }

  /**
   * Renders the post-processing stack.
   * @param {number} [deltaTime=0.016]
   */
  render(deltaTime = 0.016) {
    if (this._isWebGPU()) {
      if (!this.renderer?._initialized) return;
      const pipe = this.enabled ? this._ensureTslPipeline() : null;
      if (pipe) pipe.render();
      else this.renderer.render(this.scene, this.camera);
      return;
    }
    if (!this.enabled || !this.composer) {
      this.renderer.render(this.scene, this.camera);
      return;
    }

    this._paneMaxW = 0;
    this._paneMaxH = 0;
    this._syncComposerSize(this.width, this.height, this.pixelRatio);
    this.composer.render(deltaTime);
  }

  /**
   * Frees GPU resources and render targets.
   */
  dispose() {
    if (this._tslPipeline) {
      this._tslPipeline.dispose();
      this._tslPipeline = null;
    }
    if (this._blitQuad?.geometry?.dispose) this._blitQuad.geometry.dispose();
    if (this._blitMat?.dispose) this._blitMat.dispose();
    this._blitQuad = null;
    this._blitMat = null;
    this._blitScene = null;
    this._blitCam = null;
    if (this.gtaoPass?.blendMaterial?.dispose) this.gtaoPass.blendMaterial.dispose();
    if (this.gtaoPass?.gtaoMaterial?.dispose) this.gtaoPass.gtaoMaterial.dispose();
    if (this.gtaoPass?.dispose) this.gtaoPass.dispose();
    if (this.bloomPass?.dispose) this.bloomPass.dispose();
    if (this.bokehPass?.dispose) this.bokehPass.dispose();
    if (this.outputPass?.dispose) this.outputPass.dispose();
    if (this.composer?.renderTarget1) this.composer.renderTarget1.dispose();
    if (this.composer?.renderTarget2) this.composer.renderTarget2.dispose();
    if (this.composer?.dispose) this.composer.dispose();
    this.composer = null;
    this.gtaoPass = null;
    this.bloomPass = null;
    this.bokehPass = null;
    this.outputPass = null;
    this._suppressDof = false;
    this.renderPass = null;
  }
}

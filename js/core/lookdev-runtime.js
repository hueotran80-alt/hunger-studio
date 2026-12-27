import {
  LOOKDEV_PRESETS,
  normalizeLookDevContract,
  validateLookDevContract,
} from './lookdev-contract.js';

const colorHex = (color) => color?.getHexString ? `#${color.getHexString()}` : '#ffffff';

export class LookDevRuntime {
  constructor(studio, engine) {
    this.studio = studio;
    this.engine = engine || (typeof window !== 'undefined' ? window.engine : null);
    this.sceneManager = studio?._sceneManager || (typeof window !== 'undefined' ? window.sceneManager : null);
  }

  validate(input) {
    return validateLookDevContract(input);
  }

  _getEnvStudio() {
    return this.studio?._environmentStudio
      || this.engine?.environmentStudio
      || (typeof window !== 'undefined' ? window.environmentStudio : null);
  }

  _getCameraManager() {
    return this.studio?._cameraManager
      || this.engine?.cameraManager
      || (typeof window !== 'undefined' ? window.cameraManager : null);
  }

  readCurrent() {
    const engine = this.engine;
    const env = this._getEnvStudio();
    const cm = this._getCameraManager();
    const entry = cm?.getCameraEntry(cm.getActiveCameraObject());
    const optics = cm?.getOptics(entry);
    const camera = entry?.camera;
    const group = entry?.group;
    const forward = camera?.getWorldDirection(camera.position.clone());
    const target = group && forward
      ? [group.position.x + forward.x * (optics?.focusDistance || 5), group.position.y + forward.y * (optics?.focusDistance || 5), group.position.z + forward.z * (optics?.focusDistance || 5)]
      : [0, 1, 0];
    const lights = [];
    this.sceneManager?.rootContainer?.traverse((object) => {
      if (!object.isLight) return;
      const targetPos = object.target?.position;
      lights.push({
        name: object.name,
        role: object.userData?.lookdevRole || 'fill',
        type: object.isPointLight ? 'point' : object.isSpotLight ? 'spot' : object.isDirectionalLight ? 'directional' : object.isRectAreaLight ? 'area' : 'ambient',
        position: object.position.toArray(),
        target: targetPos ? targetPos.toArray() : [0, 0, 0],
        color: colorHex(object.color),
        intensity: object.intensity,
        distance: object.distance || 0,
        decay: object.decay ?? 2,
        width: object.width || 2.5,
        height: object.height || 2.5,
        castShadow: Boolean(object.castShadow),
      });
    });
    const toneName = String(engine?.getToneMapping?.() || 'agx').toLowerCase();
    const toneMapping = toneName.includes('aces') ? 'aces' : toneName.includes('reinhard') ? 'reinhard' : toneName.includes('linear') ? 'linear' : toneName.includes('none') ? 'none' : 'agx';
    return normalizeLookDevContract({
      id: 'current',
      shot: { role: 'master' },
      camera: {
        enabled: Boolean(entry),
        name: group?.name || 'Camera_LookDev',
        position: group?.position.toArray() || [6, 4, 8],
        target,
        ...(optics || {}),
      },
      environment: {
        hdriEnabled: Boolean(env?.hdriEnabled),
        hdriPreset: env?.currentHdriPreset || 'studio-softbox',
        hdriIntensity: env?.environmentIntensity ?? 1,
        hdriRotation: env?.environmentRotation ?? 0,
        skyEnabled: Boolean(env?.skyEnabled),
        turbidity: env?.skyParams?.turbidity ?? 6,
        rayleigh: env?.skyParams?.rayleigh ?? 1.5,
        fogEnabled: Boolean(env?.fogEnabled),
        fogDensity: env?.fogParams?.density ?? 0.028,
        fogColor: env?.fogParams?.color || '#98b8d4',
      },
      lighting: { primary: 'none', sun: { elevation: 38, azimuth: 142, intensity: 0, shadowMapSize: 2048 }, lights },
      render: {
        quality: engine?.rasterRenderer?.preset || 'studio',
        exposure: engine?.renderer?.toneMappingExposure ?? 1,
        toneMapping,
      },
      qa: { targetTexelSize: 0.04, maxClippedWhite: 0.01, maxClippedBlack: 0.03 },
    });
  }

  _captureEnvironmentState() {
    const env = this._getEnvStudio();
    const raster = this.engine?.rasterRenderer;
    const post = raster?.postProcessing;
    const lightState = (light) => light ? {
      position: light.position.toArray(),
      target: light.target?.position?.toArray?.() || null,
      intensity: light.intensity,
      color: colorHex(light.color),
      mapWidth: light.shadow?.mapSize?.width || 0,
      mapHeight: light.shadow?.mapSize?.height || 0,
    } : null;
    return {
      environment: env ? {
        hdriEnabled: Boolean(env.hdriEnabled),
        hdriPreset: env.currentHdriPreset,
        hdriIntensity: env.environmentIntensity,
        hdriRotation: env.environmentRotation,
        showHdriBackground: Boolean(env.showHdriBackground),
        backgroundBlurriness: env.backgroundBlurriness,
        skyEnabled: Boolean(env.skyEnabled),
        skyParams: { ...(env.skyParams || {}) },
        fogEnabled: Boolean(env.fogEnabled),
        fogParams: { ...(env.fogParams || {}) },
      } : null,
      render: {
        quality: raster?.preset || 'studio',
        toneMapping: this.engine?.renderer?.toneMapping,
        exposure: this.engine?.renderer?.toneMappingExposure,
        postSettings: post ? JSON.parse(JSON.stringify(post.settings)) : null,
      },
      lights: {
        sun: this.engine?.lights?.sun ?? null,
        key: lightState(this.engine?.lights?.keyLight),
        fill: lightState(this.engine?.lights?.fillLight),
        rim: lightState(this.engine?.lights?.rimLight),
        ambient: lightState(this.engine?.lights?.ambient),
      },
    };
  }

  _applyEnvironmentState(state) {
    if (!state) return;
    const env = this._getEnvStudio();
    if (env && state.environment) {
      const s = state.environment;
      // Never replace a user import made after this history entry.
      if (!env.customHdrSource && !env.customHdrTexture && !env.customHdrPmremTarget) {
        env.currentHdriPreset = s.hdriPreset;
        env.enableHdri(s.hdriEnabled);
        env.setEnvironmentIntensity(s.hdriIntensity);
        env.setEnvironmentRotation(s.hdriRotation);
      }
      if (env.toggleHdriBackground) env.toggleHdriBackground(s.showHdriBackground);
      if (env.setBackgroundBlurriness) env.setBackgroundBlurriness(s.backgroundBlurriness);
      env.enableSky(s.skyEnabled, s.skyParams);
      env.enableFog(s.fogEnabled, s.fogParams, { restoreRange: true });
    }
    const raster = this.engine?.rasterRenderer;
    if (raster) raster.setPreset(state.render.quality);
    if (raster?.postProcessing && state.render.postSettings) {
      raster.postProcessing.configurePasses(state.render.postSettings);
    }
    this.engine?.setToneMapping?.(state.render.toneMapping, state.render.exposure);
    const restoreLight = (light, snapshot) => {
      if (!light || !snapshot) return;
      light.position.fromArray(snapshot.position);
      if (snapshot.target && light.target) light.target.position.fromArray(snapshot.target);
      light.intensity = snapshot.intensity;
      light.color?.set?.(snapshot.color);
      if (light.shadow?.mapSize && snapshot.mapWidth && snapshot.mapHeight) {
        light.shadow.mapSize.set(snapshot.mapWidth, snapshot.mapHeight);
      }
      light.updateMatrixWorld?.(true);
      light.target?.updateMatrixWorld?.(true);
    };
    if (this.engine?.lights) this.engine.lights.sun = state.lights.sun;
    this.engine?.refreshShadowBudget?.();
    restoreLight(this.engine?.lights?.keyLight, state.lights.key);
    restoreLight(this.engine?.lights?.fillLight, state.lights.fill);
    restoreLight(this.engine?.lights?.rimLight, state.lights.rim);
    restoreLight(this.engine?.lights?.ambient, state.lights.ambient);
    this.engine?.markShadowDirty?.();
    this.engine?.requestRender?.();
  }

  _removeOwned() {
    const owned = [];
    this.sceneManager?.rootContainer?.traverse((object) => {
      if (object.userData?.lookdevOwned) owned.push(object);
    });
    for (const object of owned) this.sceneManager.removeObject(object, true, false);
  }

  _markOwned(object, contract, role) {
    object.userData.lookdevOwned = true;
    object.userData.lookdevContractId = contract.id;
    if (role) object.userData.lookdevRole = role;
    return object;
  }

  _createLight(spec, contract) {
    const light = this.studio.addLight({
      type: spec.type,
      name: spec.name,
      x: spec.position[0], y: spec.position[1], z: spec.position[2],
      color: spec.color,
      intensity: spec.intensity,
      distance: spec.distance,
    });
    light.decay = spec.decay;
    light.castShadow = Boolean(spec.castShadow) && spec.type !== 'area';
    if (spec.type === 'area') {
      light.width = spec.width;
      light.height = spec.height;
      light.lookAt(...spec.target);
      light.rotateY(Math.PI);
    } else if (spec.type === 'spot' || spec.type === 'directional') {
      light.target.position.set(...spec.target);
      light.target.userData.isHelper = true;
      light.target.userData.selectable = false;
      this._markOwned(light.target, contract, 'target');
      if (!light.target.parent) this.sceneManager.addObject(light.target, this.sceneManager.rootContainer, false, true);
      light.target.updateMatrixWorld(true);
    }
    return this._markOwned(light, contract, spec.role);
  }

  apply(input, options = {}) {
    const validation = this.validate(input);
    if (!validation.ok) {
      return { ok: false, code: 'E_INVALID_CONTRACT', errors: validation.errors };
    }
    const contract = validation.contract;
    const sm = this.sceneManager;
    if (!sm || !this.studio || !this.engine) return { ok: false, code: 'E_UNSUPPORTED' };
    // Switching to a procedural preset disposes the imported texture and PMREM.
    // JSON history cannot recreate these GPU resources.
    const env = this._getEnvStudio();
    if (env?.customHdrSource || env?.customHdrTexture || env?.customHdrPmremTarget) {
      return { ok: false, code: 'E_UNSUPPORTED', message: 'Select a built-in environment before applying LookDev. Undo cannot restore an imported HDR texture.' };
    }
    const useBatch = options.useBatch !== false;
    const label = options.label || `Apply Look-Dev: ${contract.id}`;
    const rollbackOwnedBatch = (ownedBatch) => {
      if (!ownedBatch || !Array.isArray(sm._batchStack)) return { foreignConflict: false };
      const topIdx = sm._batchStack.length - 1;
      const idx = sm._batchStack.indexOf(ownedBatch);
      const foreignConflict = idx !== -1 && idx !== topIdx;
      if (idx !== -1) sm._batchStack.splice(idx, 1);
      for (let i = (ownedBatch.commands?.length || 0) - 1; i >= 0; i--) {
        try { ownedBatch.commands[i].undo?.(); } catch (_) {}
      }
      return { foreignConflict };
    };
    let beforeEnvironment = null;
    let ownedBatch = null;
    try {
      options.assertActive?.();
      beforeEnvironment = this._captureEnvironmentState();
      if (useBatch) ownedBatch = sm.beginBatch(label);
      if (options.replace !== false) this._removeOwned();
      let cameraGroup = null;
      if (contract.camera.enabled) {
        const c = contract.camera;
        cameraGroup = this.studio.addCamera({
          name: c.name,
          x: c.position[0], y: c.position[1], z: c.position[2],
          targetX: c.target[0], targetY: c.target[1], targetZ: c.target[2],
          focalLength: c.focalLengthMm,
          sensorWidth: c.sensorWidthMm,
          sensorHeight: c.sensorHeightMm,
          sensorFit: c.sensorFit,
          shiftX: c.shiftX,
          shiftY: c.shiftY,
          focusDistance: c.focusDistance,
          apertureFstop: c.apertureFstop,
          dof: c.dof,
          frameFillRatio: c.frameFillRatio,
        });
        this._markOwned(cameraGroup, contract, 'camera');
        if (c.frameTarget) this.studio.frameCamera(c.frameTarget, { fillRatio: c.frameFillRatio });
      }

      if (env) {
        env.enableHdri(contract.environment.hdriEnabled);
        if (contract.environment.hdriEnabled) {
          env.setHdriPreset(contract.environment.hdriPreset);
          env.setEnvironmentIntensity(contract.environment.hdriIntensity);
          env.setEnvironmentRotation(contract.environment.hdriRotation);
        }
        if (contract.environment.skyEnabled) {
          env.enableSky(true, {
            elevation: contract.lighting.sun.elevation,
            azimuth: contract.lighting.sun.azimuth,
            turbidity: contract.environment.turbidity,
            rayleigh: contract.environment.rayleigh,
          });
        } else {
          env.enableSky(false);
        }
        env.enableFog(contract.environment.fogEnabled, {
          color: contract.environment.fogColor,
          density: contract.environment.fogDensity,
        });
      }

      if (contract.lighting.primary === 'sun') {
        this.studio.setupSunLight({
          elevation: contract.lighting.sun.elevation,
          azimuth: contract.lighting.sun.azimuth,
          intensity: contract.lighting.sun.intensity,
          shadowMapSize: contract.lighting.sun.shadowMapSize,
          withSky: contract.environment.skyEnabled,
        });
      } else if (this.engine.lights?.keyLight) {
        this.engine.lights.sun = null;
        this.engine.lights.keyLight.intensity = 0;
      }
      const lights = contract.lighting.lights.map((spec) => this._createLight(spec, contract));
      this.studio.setRenderQuality(contract.render.quality, {
        exposure: contract.render.exposure,
        ao: true,
        bloom: true,
        dof: contract.camera.dof,
      });
      this.engine.setToneMapping?.(contract.render.toneMapping, contract.render.exposure);
      const afterEnvironment = this._captureEnvironmentState();
      if (useBatch) {
        sm.recordExecutedCommand({
          description: 'Look-Dev Environment & Exposure',
          bytes: 0,
          execute: () => this._applyEnvironmentState(afterEnvironment),
          undo: () => this._applyEnvironmentState(beforeEnvironment),
        });
      }
      if (cameraGroup && options.selectCamera !== false) sm.setSelection([cameraGroup]);
      options.assertActive?.();
      const result = { ok: true, contract, camera: cameraGroup, lights };
      if (options.audit) result.audit = this.audit(contract);
      if (useBatch) {
        if (sm._batchStack?.at(-1) !== ownedBatch) {
          rollbackOwnedBatch(ownedBatch);
          try { this._applyEnvironmentState(beforeEnvironment); } catch (_) {}
          return { ok: false, code: 'E_TX_CONFLICT', message: 'Foreign batch interfered with Look-Dev apply.' };
        }
        sm.endBatch();
      }
      return result;
    } catch (error) {
      const { foreignConflict } = rollbackOwnedBatch(ownedBatch);
      if (beforeEnvironment) {
        try { this._applyEnvironmentState(beforeEnvironment); } catch (_) {}
      }
      if (foreignConflict) {
        return { ok: false, code: 'E_TX_CONFLICT', message: 'Foreign batch interfered with Look-Dev rollback.' };
      }
      return { ok: false, code: error?.code || 'E_LOOKDEV_APPLY', message: error?.message || String(error) };
    }
  }

  audit(input = null) {
    const validation = input ? this.validate(input) : { ok: true, contract: this.readCurrent() };
    if (!validation.ok) return { ok: false, code: 'E_INVALID_CONTRACT', errors: validation.errors };
    const exposure = this.studio.auditExposure?.({ width: 384 }) || { ok: false, code: 'E_UNSUPPORTED' };
    if (!exposure.ok) return { ok: false, code: exposure.code || exposure.error || 'E_EXPOSURE_AUDIT', exposure };
    const qa = validation.contract.qa;
    const qaOk = exposure.clippedWhiteRatio <= qa.maxClippedWhite && exposure.clippedBlackRatio <= qa.maxClippedBlack;
    return {
      ok: qaOk,
      contract: validation.contract,
      exposure,
      qa: { ...qa, passed: qaOk },
    };
  }

  listPresets() {
    return Object.keys(LOOKDEV_PRESETS);
  }
}

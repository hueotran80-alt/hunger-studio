import { hidePanel } from './panel-host.js';
import { VideoExportManager, VIDEO_BUDGET, normalizeVideoFormat } from '../render/video-export.js';
import { RESOLUTION_PRESETS, computeScaledResolution, computeRecommendedBitrate, detectAnimationFrameRange } from './video-settings.js';

export const videoRenderControlsMethods = {
  _bindDialogEvents() {
    const backdrop = this._backdrop;

    const close = () => {
      if (this.busy) {
        this._closeWhenDone = true;
        this.cancel();
        this._setStatus('Cancelling render…', '');
      } else {
        hidePanel(backdrop);
      }
    };

    this._q('#vr-btn-close').addEventListener('click', close);
    backdrop.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      // Prevent studio viewport shortcuts (G/R/S/X/Space) while dialog is open
      e.stopPropagation();
    });

    // Engine toggle
    this._q('#vr-engine').addEventListener('change', () => {
      const val = this._q('#vr-engine').value;
      const isCyclesLike = val === 'rust' || val === 'webgpu';
      this._q('#vr-eevee-opts').style.display = isCyclesLike ? 'none' : 'block';
      this._q('#vr-cycles-opts').style.display = isCyclesLike ? 'block' : 'none';
      const badge = this._q('#vr-engine-badge');
      if (val === 'webgpu') {
        badge.textContent = 'Cycles X · WebGPU Compute + Rust BVH';
      } else if (val === 'rust') {
        badge.textContent = 'Cycles · Rust WASM Multi-Thread + SAB';
      } else {
        badge.textContent = 'EEVEE · WebGL Zero-Copy GPU';
      }
      const upscaleWrap = this._q('#vr-webgpu-upscale-wrap');
      if (upscaleWrap) upscaleWrap.style.display = val === 'webgpu' ? 'block' : 'none';
      const maxDim = val === 'webgpu' ? VIDEO_BUDGET.MAX_WEBGPU_DIM : VIDEO_BUDGET.MAX_DIM;
      if (this._q('#vr-width')) this._q('#vr-width').max = String(maxDim);
      if (this._q('#vr-height')) this._q('#vr-height').max = String(maxDim);
      badge.classList.toggle('rust', isCyclesLike);
      this._refreshComputedReadout();
    });

    // Resolution preset
    this._q('#vr-res-preset').addEventListener('change', () => {
      const key = this._q('#vr-res-preset').value;
      const preset = RESOLUTION_PRESETS[key];
      if (key === '4k') {
        const engSel = this._q('#vr-engine');
        if (engSel && engSel.value !== 'webgpu') {
          engSel.value = 'webgpu';
          engSel.dispatchEvent(new Event('change'));
        }
        const upSel = this._q('#vr-upscale');
        if (upSel) upSel.value = 'off';
        this._q('#vr-4k-profile').value = 'custom';
        this._q('#vr-scale-pct').value = '100';
      }
      if (key === 'viewport') {
        const canvas = this._getEngine()?.renderer?.domElement;
        const w = Math.min(VIDEO_BUDGET.MAX_DIM, Math.max(64, canvas?.clientWidth || 1280));
        const h = Math.min(VIDEO_BUDGET.MAX_DIM, Math.max(64, canvas?.clientHeight || 720));
        this._q('#vr-width').value = w & ~1;
        this._q('#vr-height').value = h & ~1;
      } else if (preset && preset.width > 0) {
        this._q('#vr-width').value = preset.width;
        this._q('#vr-height').value = preset.height;
      }
      this._refreshComputedReadout();
    });

    // WebGPU 4K Quick Profiles (Opt A3 / Opt A1 / Opt A2)
    const profileSel = this._q('#vr-4k-profile');
    if (profileSel) {
      profileSel.addEventListener('change', () => {
        const mode = profileSel.value;
        if (mode === 'custom') return;
        const engSel = this._q('#vr-engine');
        if (engSel && engSel.value !== 'webgpu') {
          engSel.value = 'webgpu';
          engSel.dispatchEvent(new Event('change'));
        }
        const resSel = this._q('#vr-res-preset');
        if (resSel) resSel.value = '4k';
        const p4k = RESOLUTION_PRESETS['4k'];
        if (p4k) {
          this._q('#vr-width').value = p4k.width;
          this._q('#vr-height').value = p4k.height;
        }
        if (this._q('#vr-scale-pct')) this._q('#vr-scale-pct').value = '100';
        const upSel = this._q('#vr-upscale');
        const smpSel = this._q('#vr-rust-samples');
        if (mode === 'opt_a3') {
          if (upSel) upSel.value = 'tsr_3x';
          if (smpSel) smpSel.value = '2';
        } else if (mode === 'opt_a1') {
          if (upSel) upSel.value = 'tsr_2x';
          if (smpSel) smpSel.value = '1';
        } else if (mode === 'opt_a2') {
          if (upSel) upSel.value = 'tsr_2x';
          if (smpSel) smpSel.value = '2';
        }
        this._refreshComputedReadout();
      });
      ['#vr-upscale', '#vr-rust-samples'].forEach((sel) => {
        this._q(sel)?.addEventListener('change', () => {
          profileSel.value = 'custom';
        });
      });
    }

    const onCustomDim = () => {
      this._q('#vr-res-preset').value = 'custom';
      this._refreshComputedReadout();
    };
    this._q('#vr-width').addEventListener('input', onCustomDim);
    this._q('#vr-height').addEventListener('input', onCustomDim);

    ['#vr-scale-pct', '#vr-start', '#vr-end', '#vr-step', '#vr-fps', '#vr-format', '#vr-quality', '#vr-camera'].forEach((sel) => {
      this._q(sel).addEventListener('change', () => this._refreshComputedReadout());
      this._q(sel).addEventListener('input', () => this._refreshComputedReadout());
    });

    // Sliders readouts
    this._q('#vr-rust-shutter').addEventListener('input', (e) => {
      this._q('#vr-shutter-val').textContent = Number(e.target.value).toFixed(2);
    });
    this._q('#vr-exposure').addEventListener('input', (e) => {
      this._q('#vr-exp-val').textContent = Number(e.target.value).toFixed(2);
    });
    this._q('#vr-contrast').addEventListener('input', (e) => {
      this._q('#vr-con-val').textContent = Number(e.target.value).toFixed(2);
    });
    this._q('#vr-vignette').addEventListener('input', (e) => {
      this._q('#vr-vig-val').textContent = Number(e.target.value).toFixed(2);
    });

    // Sync Timeline & Fit Keyframes
    this._q('#vr-btn-sync-tl').addEventListener('click', () => {
      const tl = this._getTimeline();
      if (!tl) return;
      this._q('#vr-start').value = Math.max(0, Math.round(tl.startFrame || 0));
      this._q('#vr-end').value = Math.max(1, Math.round(tl.endFrame || 100));
      const fpsStr = String(Math.round(tl.fps || 30));
      const fpsSel = this._q('#vr-fps');
      if ([...fpsSel.options].some((o) => o.value === fpsStr)) fpsSel.value = fpsStr;
      this._refreshComputedReadout();
    });

    this._q('#vr-btn-fit-kf').addEventListener('click', () => {
      const tl = this._getTimeline();
      const range = detectAnimationFrameRange(tl);
      this._q('#vr-start').value = range.startFrame;
      this._q('#vr-end').value = range.endFrame;
      this._refreshComputedReadout();
      this._setStatus(
        range.hasKeyframes
          ? `Fitted range to keyframes/clip: ${range.startFrame} – ${range.endFrame}.`
          : 'No keyframes detected — using Timeline range (or enable Turntable 360°).',
        ''
      );
    });

    // Turntable quick toggle
    this._q('#vr-turntable').addEventListener('change', (e) => {
      const tl = this._getTimeline();
      if (!tl) return;
      if (e.target.checked && !tl.turntable?.active) {
        tl.startTurntable?.();
      } else if (!e.target.checked && tl.turntable?.active) {
        tl.stopTurntable?.();
      }
    });

    // Physics Bake shortcut
    this._q('#vr-btn-bake-physics').addEventListener('click', async () => {
      const sim = this._getSimulationManager();
      const tl = this._getTimeline();
      if (!sim || typeof sim.bake !== 'function') return;
      const start = Math.max(0, parseInt(this._q('#vr-start').value, 10) || 0);
      const end = Math.max(start + 1, parseInt(this._q('#vr-end').value, 10) || 100);
      const fps = tl?.fps || parseInt(this._q('#vr-fps')?.value, 10) || 30;
      this._setStatus(`Baking physics frames ${start}..${end} to Timeline…`, '');
      try {
        await sim.ensureInit?.();
        const res = sim.bake({ fps, frames: end - start, startFrame: start });
        if (!res) {
          this._setStatus('No rigid bodies to bake to Timeline.', 'err');
          return;
        }
        this._q('#vr-step-physics').checked = false;
        this._setStatus(`Physics baked to Timeline (${start}–${end}). Ready to render!`, 'ok');
      } catch (err) {
        this._setStatus(`Physics bake error: ${err?.message || err}`, 'err');
      }
    });

    // Audio upload & Mocap audio
    const audioInput = this._q('#vr-audio-input');
    this._q('#vr-btn-audio').addEventListener('click', () => audioInput.click());
    audioInput.addEventListener('change', () => {
      const f = audioInput.files?.[0];
      if (!f) return;
      this._audioFile = f;
      this._audioLabel = f.name;
      this._updateAudioUI();
    });
    this._q('#vr-btn-mocap-audio').addEventListener('click', () => {
      const mocap = this.app?.mocapUI || (typeof window !== 'undefined' ? window.mocapUI : null);
      const src = mocap?._getAudioSource?.({ includeAudio: true })
        || mocap?._uploadedFile
        || mocap?.uploadedVideoFile
        || mocap?.videoElement?.currentSrc
        || null;
      if (src) {
        this._audioFile = src;
        this._audioLabel = 'Mocap Source Video Audio';
        this._updateAudioUI();
      }
    });
    this._q('#vr-btn-audio-clear').addEventListener('click', () => {
      this._audioFile = null;
      this._audioLabel = '';
      audioInput.value = '';
      this._updateAudioUI();
    });

    // Main render actions
    this._q('#vr-btn-preview').addEventListener('click', () => this.renderPreviewFrame());
    this._q('#vr-btn-start').addEventListener('click', () => this.startRender());
    this._q('#vr-btn-cancel').addEventListener('click', () => {
      this.cancel();
      this._setStatus('Cancelling render…', '');
    });
    this._q('#vr-btn-download').addEventListener('click', () => {
      if (this._lastResult?.blob) {
        const exp = new VideoExportManager();
        exp.downloadBlob(this._lastResult.blob, this._lastResult.filename);
      }
    });
  },

  _syncDynamicOptions() {
    // Populate cameras
    const camSel = this._q('#vr-camera');
    const prevVal = camSel.value || 'active';
    const cm = this._getCameraManager();
    const activeCamObj = cm?.getActiveCameraObject?.();
    const opts = [];
    if (activeCamObj) {
      opts.push({ value: 'active', label: `Active Camera (${activeCamObj.name})` });
    }
    opts.push({ value: 'viewport', label: 'Viewport Camera (Current View)' });
    if (cm?.cameras?.length) {
      for (const entry of cm.cameras) {
        if (!entry?.group) continue;
        opts.push({ value: entry.group.uuid, label: `Camera: ${entry.group.name}` });
      }
    }
    camSel.textContent = '';
    for (const o of opts) {
      const optEl = document.createElement('option');
      optEl.value = String(o.value ?? '');
      optEl.textContent = String(o.label ?? '');
      camSel.appendChild(optEl);
    }
    if (opts.some((o) => o.value === prevVal)) camSel.value = prevVal;

    // Turntable state
    const tl = this._getTimeline();
    this._q('#vr-turntable').checked = Boolean(tl?.turntable?.active);

    // Physics row visibility
    this._q('#vr-physics-row').style.display = this._hasDynamicPhysics() ? 'flex' : 'none';

    // Mocap audio shortcut visibility
    const mocap = this.app?.mocapUI || (typeof window !== 'undefined' ? window.mocapUI : null);
    const hasMocapAudio = Boolean(mocap?._uploadedFile || mocap?.uploadedVideoFile || mocap?.videoElement?.currentSrc);
    this._q('#vr-btn-mocap-audio').style.display = hasMocapAudio ? 'inline-flex' : 'none';
    this._updateAudioUI();
  },

  _updateAudioUI() {
    const label = this._q('#vr-audio-label');
    const clearBtn = this._q('#vr-btn-audio-clear');
    if (this._audioFile) {
      label.textContent = this._audioLabel || 'Audio attached';
      label.style.color = '#6fdc96';
      clearBtn.style.display = 'inline-flex';
    } else {
      label.textContent = 'No audio track';
      label.style.color = '#8c95a3';
      clearBtn.style.display = 'none';
    }
  },

  _updateCapabilityBanner() {
    const bar = this._q('#vr-cap-bar');
    if (!bar) return;
    const c = this._capabilities;
    const g = this._gpuAdapterInfo;
    const parts = [];
    if (c) {
      parts.push(c.mp4 ? (c.mp4Hardware ? 'MP4 H.264 (HW GPU) ✓' : 'MP4 H.264 ✓') : 'MP4 ✗');
      parts.push(c.webm ? (c.webmHardware ? 'WebM VP9 (HW) ✓' : 'WebM VP9 ✓') : 'WebM ✗');
      parts.push('PNG ZIP ✓');
      if (c.audioWebCodecs) parts.push('Audio ✓');
    }
    if (g?.supported) {
      const tierTag = g.tier === 'discrete' ? 'Discrete GPU' : (g.tier === 'software' ? 'Software Fallback' : 'GPU');
      parts.push(`${g.label} (${tierTag})`);
    }
    const hasWebGpu = typeof navigator !== 'undefined' && Boolean(navigator.gpu);
    const hasSab = typeof SharedArrayBuffer !== 'undefined' && typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;
    const hwBadge = this._q('#vr-wasm-badge');
    if (hwBadge) {
      const hw = [];
      if (g?.supported && !g.isFallback) {
        hw.push(g.tier === 'discrete' ? 'dGPU' : 'WebGPU');
      } else if (hasWebGpu) {
        hw.push('WebGPU');
      }
      hw.push('Rust');
      if (hasSab) hw.push('SAB');
      hwBadge.textContent = hw.join(' · ');
      if (g?.supported) {
        hwBadge.title = `WebGPU High-Perf Adapter: ${g.label} (${g.tier}) · Max Buffer ${(g.maxBufferSize / (1024 * 1024)).toFixed(0)} MB`;
      }
    }
    if (parts.length) bar.textContent = `Ready: ${parts.join(' · ')}`;

    if (!c) return;
    // If current format is unsupported, auto-select the best supported one
    const fmtSel = this._q('#vr-format');
    if (fmtSel.value === 'mp4' && !c.mp4) {
      fmtSel.value = c.webm ? 'webm' : 'png-sequence';
      this._refreshComputedReadout();
    } else if (fmtSel.value === 'webm' && !c.webm) {
      fmtSel.value = c.mp4 ? 'mp4' : 'png-sequence';
      this._refreshComputedReadout();
    }
  },

  _readOptionsFromUI() {
    const rawEngine = this._q('#vr-engine').value;
    const engine = rawEngine === 'rust' ? 'rust' : (rawEngine === 'webgpu' ? 'webgpu' : 'raster');
    const format = normalizeVideoFormat(this._q('#vr-format').value);
    const rawW = parseInt(this._q('#vr-width').value, 10) || 1280;
    const rawH = parseInt(this._q('#vr-height').value, 10) || 720;
    const scalePercent = parseInt(this._q('#vr-scale-pct').value, 10) || 100;
    const { width, height } = computeScaledResolution(rawW, rawH, scalePercent, format, engine);

    const pct = Math.max(10, Math.min(100, scalePercent)) / 100;
    const exceedsBudget = Math.round(rawW*pct) > width+1 || Math.round(rawH*pct) > height+1;
    const startFrame = Math.max(0, parseInt(this._q('#vr-start').value, 10) || 0);
    const endFrame = Math.max(startFrame, parseInt(this._q('#vr-end').value, 10) || startFrame);
    const frameStep = Math.max(1, Math.min(30, parseInt(this._q('#vr-step').value, 10) || 1));
    const fps = Math.max(12, Math.min(60, parseInt(this._q('#vr-fps').value, 10) || 30));
    const totalFrames = Math.max(1, Math.floor((endFrame - startFrame) / frameStep) + 1);
    const upscale = engine === 'webgpu' ? (this._q('#vr-upscale')?.value || 'auto') : 'off';
    const postPreset = this._q('#vr-post-preset').value || 'studio';
    const quality = this._q('#vr-quality').value || 'standard';
    const bitrate = computeRecommendedBitrate(width, height, fps, quality);
    const transparent = Boolean(this._q('#vr-transparent').checked && format !== 'mp4');
    const camResolved = this._resolveCamera(this._q('#vr-camera').value || 'active');

    const exposure = parseFloat(this._q('#vr-exposure').value) || 1.0;
    const contrast = parseFloat(this._q('#vr-contrast').value) || 1.0;
    const vignette = parseFloat(this._q('#vr-vignette').value) || 0.0;
    const hasGrade = Math.abs(contrast - 1) > 1e-3 || vignette > 1e-3;

    return {
      engine,
      postPreset,
      postProcess: postPreset !== 'fast',
      rustSamples: parseInt(this._q('#vr-rust-samples').value, 10) || 16,
      rustMaxBounces: parseInt(this._q('#vr-rust-bounces').value, 10) || 5,
      rustThreads: parseInt(this._q('#vr-rust-threads').value, 10) || 0,
      rustTonemap: this._q('#vr-rust-tonemap').value || 'agx',
      rustTonemapLook: this._q('#vr-rust-look')?.value || 'base',
      rustDenoise: Boolean(this._q('#vr-rust-denoise').checked),
      rustTemporal: Boolean(this._q('#vr-rust-temporal').checked),
      rustShutter: parseFloat(this._q('#vr-rust-shutter').value) || 0,
      upscale,
      exceedsBudget,
      exposure,
      width,
      height,
      fps,
      bitrate,
      startFrame,
      endFrame,
      frameStep,
      totalFrames,
      format,
      transparent,
      camera: camResolved.camera,
      cameraName: camResolved.label,
      stepPhysics: Boolean(this._q('#vr-step-physics').checked),
      audioSource: format === 'png-sequence' ? null : this._audioFile,
      includeAudio: format !== 'png-sequence' && Boolean(this._audioFile),
      metadataBurnIn: this._q('#vr-metadata-burnin').checked
        ? { position: this._q('#vr-metadata-pos').value || 'bottom' }
        : false,
      colorGrade: hasGrade
        ? { exposure: 1.0, contrast, saturation: 1.0, vignette }
        : null,
      filename: this._q('#vr-filename').value?.trim() || 'animation_render',
    };
  },
};

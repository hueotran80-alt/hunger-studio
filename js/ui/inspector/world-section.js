/**
 * Inspector World Background, HDRI/Fog, Exposure QA & Look-Dev Contract Section.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import * as THREE from 'three';
import { escapeHtml } from '../../core/escape-html.js';

export function renderWorldSection(insp) {
  const env = typeof window !== 'undefined' ? window.environmentStudio : null;
  const engine = insp.engine || (typeof window !== 'undefined' ? window.engine : null) || insp.sceneManager?.engine || null;
  const scene = engine?.scene || insp.sceneManager?.scene || null;
  const card = insp.createCard('World Background & Lighting', true);

  const bgHex = scene?.background?.isColor
    ? `#${scene.background.getHexString()}`
    : (env?.skyBgColor || '#282828');
  const hdriEnabled = Boolean(env?.hdriEnabled);
  const hdriPreset = env?.currentHdriPreset || 'studio-softbox';
  const envIntensity = Number(env?.envIntensity ?? scene?.environmentIntensity ?? 1.0);
  const envRotDeg = Math.round(THREE.MathUtils.radToDeg(env?.envRotationRad ?? 0));
  const fogEnabled = Boolean(env?.fogEnabled);
  const fogFar = Number(scene?.fog?.far || env?.fogParams?.far || 140);
  const fogDensity = Math.max(0.002, Math.min(0.15, Number(env?.fogParams?.density ?? ((3.912 / fogFar) || 0.028))));
  const skyEnabled = Boolean(env?.skyEnabled);
  const exposure = Number(engine?.renderer?.toneMappingExposure ?? 1.0);

  const presets = env?.getAvailableHdriPresets?.() || [
    { key: 'studio-softbox', label: 'Studio Softbox' },
    { key: 'golden-sunset', label: 'Golden Sunset' },
    { key: 'cyberpunk-neon', label: 'Cyberpunk Neon' },
    { key: 'industrial-warehouse', label: 'Industrial Warehouse' },
  ];

  card.body.innerHTML = `
    <div class="prop-row">
      <span class="prop-label">Background</span>
      <div class="prop-color-wrap">
        <input type="color" class="prop-color-input" id="world-bg-color" value="${bgHex}" />
        <span class="prop-color-hex" id="world-bg-hex">${bgHex.toUpperCase()}</span>
      </div>
    </div>
    <div class="prop-row">
      <span class="prop-label">HDRI / IBL</span>
      <label class="prop-checkbox-wrap" style="font-size:11px; flex:1;">
        <input type="checkbox" class="prop-checkbox" id="world-hdri-enable" ${hdriEnabled ? 'checked' : ''} />
        Enable HDRI Environment
      </label>
    </div>
    <div class="prop-row">
      <span class="prop-label">HDRI Preset</span>
      <select id="world-hdri-preset" style="flex:1; background: var(--b-bg-input); color: var(--b-text-primary); border: 1px solid var(--b-border-dark); padding: 2px 6px; font-size: 11px; border-radius: 3px;">
        ${presets.map((p) => `<option value="${escapeHtml(p.key)}" ${p.key === hdriPreset ? 'selected' : ''}>${escapeHtml(p.label)}</option>`).join('')}
      </select>
    </div>
    <div class="prop-row">
      <span class="prop-label">Strength</span>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="world-env-intensity" min="0" max="5" step="0.05" value="${envIntensity.toFixed(2)}" />
        <span class="prop-slider-val" id="world-env-intensity-val">${envIntensity.toFixed(2)}</span>
      </div>
    </div>
    <div class="prop-row">
      <span class="prop-label">Rotation</span>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="world-env-rotation" min="-180" max="180" step="1" value="${envRotDeg}" />
        <span class="prop-slider-val" id="world-env-rotation-val">${envRotDeg}°</span>
      </div>
    </div>
    <div class="prop-row">
      <span class="prop-label">Sky Dome</span>
      <label class="prop-checkbox-wrap" style="font-size:11px; flex:1;">
        <input type="checkbox" class="prop-checkbox" id="world-sky-enable" ${skyEnabled ? 'checked' : ''} />
        Procedural Sky
      </label>
    </div>
    <div class="prop-row">
      <span class="prop-label">Atmos Fog</span>
      <div style="display:flex; align-items:center; gap:6px; flex:1;">
        <input type="checkbox" class="prop-checkbox" id="world-fog-enable" ${fogEnabled ? 'checked' : ''} />
        <input type="range" class="prop-slider" id="world-fog-density" min="0.002" max="0.15" step="0.001" value="${fogDensity.toFixed(3)}" style="flex:1;" />
      </div>
    </div>
    <div class="prop-row">
      <span class="prop-label">Vol Anisotropy</span>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="world-vol-aniso" aria-label="Volumetric Anisotropy" min="-0.85" max="0.85" step="0.05" value="${Number(scene?.userData?.volume?.anisotropy ?? 0.5).toFixed(2)}" />
        <span class="prop-slider-val" id="world-vol-aniso-val">${Number(scene?.userData?.volume?.anisotropy ?? 0.5).toFixed(2)}</span>
      </div>
    </div>
    <div class="prop-row">
      <span class="prop-label">Height Falloff</span>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="world-vol-falloff" aria-label="Volumetric Height Falloff" min="0" max="3.0" step="0.05" value="${Number(scene?.userData?.volume?.heightFalloff ?? 0).toFixed(2)}" />
        <span class="prop-slider-val" id="world-vol-falloff-val">${Number(scene?.userData?.volume?.heightFalloff ?? 0).toFixed(2)}</span>
      </div>
    </div>
    <div class="prop-row">
      <span class="prop-label">3D Noise</span>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="world-vol-noise" aria-label="Volumetric 3D Noise" min="0" max="1" step="0.05" value="${Number(scene?.userData?.volume?.noiseAmount ?? 0).toFixed(2)}" />
        <span class="prop-slider-val" id="world-vol-noise-val">${Number(scene?.userData?.volume?.noiseAmount ?? 0).toFixed(2)}</span>
      </div>
    </div>
    <div class="prop-row">
      <span class="prop-label">Exposure</span>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="world-exposure" min="0.2" max="3.0" step="0.05" value="${exposure.toFixed(2)}" />
        <span class="prop-slider-val" id="world-exposure-val">${exposure.toFixed(2)}</span>
      </div>
    </div>
  `;
  insp.contentBody.appendChild(card.card);

  const auditCard = insp.createCard('Exposure QA', true);
  auditCard.card.dataset.complexity = 'pro';
  auditCard.card.classList.add('prop-card-advanced');
  auditCard.body.innerHTML = `
    <div class="prop-row">
      <span class="prop-label">Rendered Frame</span>
      <button type="button" id="btn-exposure-audit" style="flex:1; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-accent-blue); color:#fff; border:1px solid var(--b-border-light);">Audit Exposure</button>
    </div>
    <canvas id="exposure-histogram" width="256" height="96" aria-label="Exposure luminance histogram" style="width:100%; height:96px; background:var(--surface-1, #15171a); border:1px solid var(--b-border-dark); border-radius:3px;"></canvas>
    <div id="exposure-status" role="status" style="margin:6px 0; font-size:11px; color:var(--b-text-secondary);">Not audited</div>
    <div class="prop-row"><span class="prop-label">Mean Luma</span><span class="prop-value" id="exposure-mean">—</span></div>
    <div class="prop-row"><span class="prop-label">P05 / P50 / P95</span><span class="prop-value" id="exposure-percentiles">—</span></div>
    <div class="prop-row"><span class="prop-label">Clipped Black</span><span class="prop-value" id="exposure-black">—</span></div>
    <div class="prop-row"><span class="prop-label">Clipped White</span><span class="prop-value" id="exposure-white">—</span></div>
    <div style="font-size:10px; color:var(--b-text-secondary); margin-top:6px;">sRGB clipping proxy from a real render; not AgX False Color.</div>
  `;
  insp.contentBody.appendChild(auditCard.card);

  const drawHistogram = (histogram) => {
    const canvas = auditCard.body.querySelector('#exposure-histogram');
    const ctx = canvas?.getContext('2d');
    if (!ctx || !Array.isArray(histogram)) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--surface-1').trim() || '#15171a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const max = Math.max(...histogram, 1e-6);
    const barW = canvas.width / histogram.length;
    for (let i = 0; i < histogram.length; i++) {
      const h = Math.max(1, (histogram[i] / max) * (canvas.height - 8));
      const l = i / Math.max(1, histogram.length - 1);
      ctx.fillStyle = `rgb(${Math.round(80 + 175 * l)},${Math.round(90 + 150 * l)},${Math.round(110 - 30 * l)})`;
      ctx.fillRect(i * barW, canvas.height - h, Math.max(1, barW - 1), h);
    }
  };

  auditCard.body.querySelector('#btn-exposure-audit')?.addEventListener('click', async () => {
    const button = auditCard.body.querySelector('#btn-exposure-audit');
    const status = auditCard.body.querySelector('#exposure-status');
    if (button) button.disabled = true;
    if (status) status.textContent = 'Auditing rendered frame…';
    try {
      const report = await window.studio.auditExposure({ width: 384 });
      if (!report.ok) {
        if (status) status.textContent = `Exposure audit failed: ${report.error || report.code || 'E_UNKNOWN'}`;
        return;
      }
      drawHistogram(report.histogram);
      const pct = (v) => `${(v * 100).toFixed(2)}%`;
      const mean = auditCard.body.querySelector('#exposure-mean');
      const percentiles = auditCard.body.querySelector('#exposure-percentiles');
      const black = auditCard.body.querySelector('#exposure-black');
      const white = auditCard.body.querySelector('#exposure-white');
      if (mean) mean.textContent = pct(report.meanLuma);
      if (percentiles) percentiles.textContent = `${pct(report.p05)} / ${pct(report.p50)} / ${pct(report.p95)}`;
      if (black) black.textContent = pct(report.clippedBlackRatio);
      if (white) white.textContent = pct(report.clippedWhiteRatio);
      if (status) {
        const state = report.assessment?.status || 'warn';
        status.textContent = `${state.toUpperCase()} · ${report.sampledPixels.toLocaleString()} pixels · dynamic range ${pct(report.dynamicRange)}`;
        status.style.color = state === 'ok' ? 'var(--status-ok, #86efac)' : (state === 'warn' ? 'var(--status-warn, #fbbf24)' : 'var(--status-danger, #f87171)');
      }
    } finally {
      if (button) button.disabled = false;
    }
  });

  const lookdevCard = insp.createCard('Look-Dev Contract', true);
  lookdevCard.card.dataset.complexity = 'pro';
  lookdevCard.card.classList.add('prop-card-advanced');
  const presetIds = window.studio?.listLookDevPresets?.() || [];
  const presetLabels = {
    archviz_day: 'Archviz Day',
    golden_hour: 'Golden Hour',
    studio_product: 'Studio Product',
    interior_warm: 'Warm Interior',
  };
  lookdevCard.body.innerHTML = `
    <div class="prop-row">
      <span class="prop-label">Preset</span>
      <select id="lookdev-preset" style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:2px 5px; font-size:11px;">
        ${presetIds.map((id) => `<option value="${escapeHtml(id)}">${escapeHtml(presetLabels[id] || id)}</option>`).join('')}
      </select>
    </div>
    <div style="display:flex; gap:6px; margin-top:6px; flex-wrap:wrap;">
      <button type="button" id="lookdev-read-current" style="flex:1; min-width:90px; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark);">Read Current</button>
      <button type="button" id="lookdev-apply" style="flex:1; min-width:90px; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-accent-blue); color:#fff; border:1px solid var(--b-border-light);">Apply Preset</button>
      <button type="button" id="lookdev-audit" style="flex:1; min-width:90px; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark);">Audit</button>
    </div>
    <div id="lookdev-status" role="status" style="margin:6px 0; font-size:11px; color:var(--b-text-secondary);">Shared contract ready</div>
    <div id="lookdev-summary" style="font-size:10px; color:var(--b-text-secondary); white-space:pre-wrap;">UI and AI use the same camera, lighting, environment and exposure contract.</div>
  `;
  insp.contentBody.appendChild(lookdevCard.card);

  const showContract = (contract) => {
    const summary = lookdevCard.body.querySelector('#lookdev-summary');
    if (summary && contract) {
      summary.textContent = `${contract.id} · ${contract.shot.role}\n${contract.camera.focalLengthMm} mm · ${contract.camera.sensorFit} · shift ${contract.camera.shiftX}/${contract.camera.shiftY}\n${contract.lighting.primary} · ${contract.lighting.lights.length} lights · exposure ${contract.render.exposure}`;
    }
  };
  lookdevCard.body.querySelector('#lookdev-read-current')?.addEventListener('click', () => {
    const contract = window.studio.readLookDevContract();
    const select = lookdevCard.body.querySelector('#lookdev-preset');
    if (select && presetIds.includes(contract.id)) select.value = contract.id;
    showContract(contract);
    const status = lookdevCard.body.querySelector('#lookdev-status');
    if (status) status.textContent = 'Current scene read into shared contract';
  });
  lookdevCard.body.querySelector('#lookdev-apply')?.addEventListener('click', () => {
    const id = lookdevCard.body.querySelector('#lookdev-preset')?.value || 'archviz_day';
    const result = window.studio.applyLookDevContract(id, { label: `Apply Look-Dev: ${id}` });
    const status = lookdevCard.body.querySelector('#lookdev-status');
    if (status) {
      status.textContent = result.ok ? `Applied ${id}` : `Apply failed: ${result.code || result.message || 'E_UNKNOWN'}`;
      status.style.color = result.ok ? 'var(--status-ok, #86efac)' : 'var(--status-danger, #f87171)';
    }
    if (result.ok) showContract(result.contract);
  });
  lookdevCard.body.querySelector('#lookdev-audit')?.addEventListener('click', () => {
    const result = window.studio.auditLookDev();
    const status = lookdevCard.body.querySelector('#lookdev-status');
    if (status) {
      status.textContent = result.ok ? 'Look-Dev audit passed' : `Audit ${result.code || result.exposure?.assessment?.status || 'warn'}`;
      status.style.color = result.ok ? 'var(--status-ok, #86efac)' : 'var(--status-warn, #fbbf24)';
    }
    if (result.contract) showContract(result.contract);
  });

  card.body.querySelector('#world-bg-color')?.addEventListener('input', (e) => {
    const hex = e.target.value;
    const hexLabel = card.body.querySelector('#world-bg-hex');
    if (hexLabel) hexLabel.textContent = hex.toUpperCase();
    if (env?.toggleHdriBackground) env.toggleHdriBackground(false);
    if (scene) scene.background = new THREE.Color(hex);
    engine?.requestRender?.();
  });

  card.body.querySelector('#world-hdri-enable')?.addEventListener('change', (e) => {
    env?.enableHdri?.(e.target.checked);
    engine?.requestRender?.();
  });

  card.body.querySelector('#world-hdri-preset')?.addEventListener('change', (e) => {
    if (env) {
      if (!env.hdriEnabled) env.enableHdri?.(true);
      env.setHdriPreset?.(e.target.value);
    }
    engine?.requestRender?.();
  });

  card.body.querySelector('#world-env-intensity')?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    if (!Number.isFinite(val)) return;
    const span = card.body.querySelector('#world-env-intensity-val');
    if (span) span.textContent = val.toFixed(2);
    if (env?.setEnvironmentIntensity) env.setEnvironmentIntensity(val);
    else if (scene) scene.environmentIntensity = val;
    engine?.requestRender?.();
  });

  card.body.querySelector('#world-env-rotation')?.addEventListener('input', (e) => {
    const deg = parseFloat(e.target.value);
    if (!Number.isFinite(deg)) return;
    const span = card.body.querySelector('#world-env-rotation-val');
    if (span) span.textContent = `${deg}°`;
    env?.setEnvironmentRotation?.(deg);
    engine?.requestRender?.();
  });

  card.body.querySelector('#world-sky-enable')?.addEventListener('change', (e) => {
    env?.enableSky?.(e.target.checked);
    engine?.requestRender?.();
  });

  const syncWorldVolume = (enabledOverride) => {
    if (!scene) return;
    const on = enabledOverride !== undefined ? Boolean(enabledOverride) : Boolean(card.body.querySelector('#world-fog-enable')?.checked);
    const dens = parseFloat(card.body.querySelector('#world-fog-density')?.value || '0.025') || 0.025;
    const aniso = parseFloat(card.body.querySelector('#world-vol-aniso')?.value || '0.5') || 0;
    const falloff = parseFloat(card.body.querySelector('#world-vol-falloff')?.value || '0') || 0;
    const noise = parseFloat(card.body.querySelector('#world-vol-noise')?.value || '0') || 0;
    scene.userData = scene.userData || {};
    if (on) {
      const prev = scene.userData.volume || {};
      scene.userData.volume = {
        ...prev,
        density: dens,
        anisotropy: aniso,
        heightFalloff: falloff,
        noiseAmount: noise,
        noiseScale: prev.noiseScale ?? 0.35,
        albedo: prev.albedo || prev.color || [0.9, 0.9, 0.92],
      };
    } else {
      scene.userData.volume = null;
    }
  };

  card.body.querySelector('#world-fog-enable')?.addEventListener('change', (e) => {
    const d = parseFloat(card.body.querySelector('#world-fog-density')?.value || '0.025');
    env?.enableFog?.(e.target.checked, { density: d });
    syncWorldVolume(e.target.checked);
    engine?.requestRender?.();
  });

  card.body.querySelector('#world-fog-density')?.addEventListener('input', (e) => {
    const d = parseFloat(e.target.value);
    if (env && Number.isFinite(d)) {
      if (!env.fogEnabled) env.enableFog?.(true, { density: d });
      else env.updateFog?.({ density: d });
    }
    if (card.body.querySelector('#world-fog-enable')) card.body.querySelector('#world-fog-enable').checked = true;
    syncWorldVolume(true);
    engine?.requestRender?.();
  });

  ['#world-vol-aniso', '#world-vol-falloff', '#world-vol-noise'].forEach((sel) => {
    card.body.querySelector(sel)?.addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      const valEl = card.body.querySelector(`${sel}-val`);
      if (valEl && Number.isFinite(v)) valEl.textContent = v.toFixed(2);
      syncWorldVolume();
      engine?.requestRender?.();
    });
  });

  card.body.querySelector('#world-exposure')?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    if (!Number.isFinite(val)) return;
    const span = card.body.querySelector('#world-exposure-val');
    if (span) span.textContent = val.toFixed(2);
    if (engine?.renderer) engine.renderer.toneMappingExposure = val;
    engine?.requestRender?.();
  });
}

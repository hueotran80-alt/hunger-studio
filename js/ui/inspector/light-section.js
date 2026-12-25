/**
 * Inspector Light Data, Shadow Budget & Influence Study Section.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import * as THREE from 'three';
import { enforceShadowBudget } from '../../core/light-helper.js';

export function renderLightSection(insp, light) {
  if (!light || !light.isLight) return;
  const engine = insp.engine || (typeof window !== 'undefined' ? window.engine : null) || insp.sceneManager?.engine || null;
  const studio = window.studio;
  const typeLabel = light.isDirectionalLight ? 'Sun (Directional)'
    : light.isSpotLight ? 'Spot Light'
    : light.isPointLight ? 'Point Light'
    : light.isRectAreaLight ? 'Area (Rect) Light'
    : light.isHemisphereLight ? 'Hemisphere Light'
    : 'Ambient Light';
  const state = studio?.getLightConfiguration?.(light) || {
    type: light.type,
    intensity: Number(light.intensity) || 0,
    effectiveIntensity: Number(light.intensity) || 0,
    exposureEV: Number(light.userData?.exposureEV) || 0,
    color: light.color?.getHexString ? `#${light.color.getHexString()}` : '#ffffff',
    temperatureK: light.userData?.temperatureK ?? null,
    distance: Number(light.distance) || 0,
    decay: Number(light.decay ?? 2),
    width: Number(light.width) || 2.5,
    height: Number(light.height) || 2.5,
    spotAngleDeg: THREE.MathUtils.radToDeg(light.angle || Math.PI / 6),
    penumbra: Number(light.penumbra ?? 0.2),
    target: [0, 0, 0],
    castShadow: Boolean(light.castShadow),
    shadowDesired: Boolean(light.userData?._shadowDesired ?? light.castShadow),
    shadowMapSize: Number(light.shadow?.mapSize?.width) || 1024,
    shadowRadius: Number(light.shadow?.radius ?? 1),
    shadowBias: Number(light.shadow?.bias ?? -0.0005),
  };
  const canShadow = Boolean(light.isDirectionalLight || light.isSpotLight || light.isPointLight);
  const canTarget = Boolean(light.isDirectionalLight || light.isSpotLight || light.isRectAreaLight);
  const canOverlay = Boolean(light.isDirectionalLight || light.isSpotLight || light.isPointLight || light.isRectAreaLight);
  const mapSize = state.shadowMapSize;
  const budget = enforceShadowBudget(insp.sceneManager || engine?.scene, light);
  const influence = studio?.getLightInfluenceInfo?.(light);
  const target = state.target || [0, 0, 0];
  const fieldStyle = 'flex:1; min-width:0; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:2px 6px; font-size:11px; border-radius:3px;';
  const halfStyle = 'width:50%; min-width:0; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:2px 6px; font-size:11px; border-radius:3px;';
  const section = (title, html) => {
    const card = insp.createCard(title, true);
    card.body.innerHTML = html;
    insp.contentBody.appendChild(card.card);
    return card;
  };

  const brightnessCard = section(`Light (${typeLabel}) — Brightness`, `
    <div class="prop-row">
      <span class="prop-label">Intensity</span>
      <input type="number" id="light-intensity" min="0" max="1000" step="0.1" value="${Number(state.intensity).toFixed(2)}" style="${fieldStyle}" />
    </div>
    <div class="prop-row">
      <span class="prop-label">Exposure EV</span>
      <input type="number" id="light-exposure" min="-10" max="10" step="0.1" value="${Number(state.exposureEV).toFixed(2)}" style="${fieldStyle}" />
    </div>
    <div class="prop-row"><span class="prop-label">Effective</span><span class="prop-value" id="light-effective-intensity">${Number(state.effectiveIntensity).toFixed(2)} · intensity × 2^EV</span></div>
  `);

  const colorCard = section('Light — Color Temperature', `
    <div class="prop-row">
      <span class="prop-label">Color</span>
      <input type="color" id="light-color" value="${state.color}" style="width:42px; height:24px; border:1px solid var(--b-border-dark); background:transparent; padding:0; border-radius:3px; cursor:pointer;" />
      <span class="prop-value" id="light-color-hex" style="margin-left:6px; font-family:monospace; font-size:11px;">${state.color.toUpperCase()}</span>
    </div>
    <div class="prop-row">
      <span class="prop-label">Temperature (K, approx.)</span>
      <input type="number" id="light-temperature" min="1000" max="40000" step="50" value="${state.temperatureK ?? ''}" placeholder="Manual color" style="${fieldStyle}" />
    </div>
    <div class="prop-value" style="font-size:10px; opacity:0.75;">Approximate blackbody → sRGB conversion; not a spectral or Blender-node equivalent. Clear the field for manual color.</div>
  `);

  let shapeRows = '';
  if (light.isSpotLight) {
    shapeRows += `
      <div class="prop-row">
        <span class="prop-label">Spot Angle</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="light-angle" min="1" max="89" step="1" value="${state.spotAngleDeg.toFixed(0)}" />
          <span class="prop-slider-val" id="light-angle-val">${state.spotAngleDeg.toFixed(0)}°</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Spot Blend</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="light-penumbra" min="0" max="1" step="0.02" value="${state.penumbra.toFixed(2)}" />
          <span class="prop-slider-val" id="light-penumbra-val">${state.penumbra.toFixed(2)}</span>
        </div>
      </div>`;
  }
  if (light.isPointLight || light.isSpotLight) {
    shapeRows += `
      <div class="prop-row">
        <label class="prop-label" for="light-radius">Radius (m, PT)</label>
        <input type="number" id="light-radius" aria-label="Light Radius in meters" min="0" max="10" step="0.02" value="${Number(state.radius ?? 0.02).toFixed(2)}" style="${fieldStyle}" />
      </div>`;
  }
  if (light.isDirectionalLight) {
    shapeRows += `
      <div class="prop-row">
        <label class="prop-label" for="light-sun-angle">Sun Angle (°)</label>
        <input type="number" id="light-sun-angle" aria-label="Sun Angular Diameter in degrees" min="0" max="30" step="0.1" value="${Number(state.sunAngleDeg ?? 0.53).toFixed(2)}" style="${fieldStyle}" />
      </div>`;
  }
  if (light.isRectAreaLight) {
    shapeRows += `
      <div class="prop-row">
        <span class="prop-label">Area W × H (m)</span>
        <div style="display:flex; gap:6px; flex:1; min-width:0;">
          <input type="number" id="light-area-w" min="0.05" max="100" step="0.1" value="${Number(state.width).toFixed(2)}" style="${halfStyle}" />
          <input type="number" id="light-area-h" min="0.05" max="100" step="0.1" value="${Number(state.height).toFixed(2)}" style="${halfStyle}" />
        </div>
      </div>`;
  }
  if (canTarget) {
    shapeRows += `
      <div class="prop-row">
        <span class="prop-label">Target X × Y × Z</span>
        <div style="display:flex; gap:4px; flex:1; min-width:0;">
          <input type="number" id="light-target-x" step="0.1" value="${Number(target[0]).toFixed(2)}" style="${halfStyle}" aria-label="Light target X" />
          <input type="number" id="light-target-y" step="0.1" value="${Number(target[1]).toFixed(2)}" style="${halfStyle}" aria-label="Light target Y" />
          <input type="number" id="light-target-z" step="0.1" value="${Number(target[2]).toFixed(2)}" style="${halfStyle}" aria-label="Light target Z" />
        </div>
      </div>
      <button type="button" id="btn-light-aim-origin" style="width:100%; margin-top:6px; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-bg-input); color:var(--b-text-secondary); border:1px solid var(--b-border-dark);">Aim Light at Origin (0, 0, 0)</button>`;
  }
  if (shapeRows) section('Light — Shape / Size', shapeRows);

  if (light.isPointLight || light.isSpotLight) {
    section('Light — Falloff', `
      <div class="prop-row">
        <span class="prop-label">Range (m, 0 = no cutoff)</span>
        <input type="number" id="light-distance" min="0" max="1000" step="0.5" value="${Number(state.distance).toFixed(2)}" style="${fieldStyle}" />
      </div>
      <div class="prop-row">
        <span class="prop-label">Decay</span>
        <input type="number" id="light-decay" min="0" max="4" step="0.1" value="${Number(state.decay).toFixed(2)}" style="${fieldStyle}" />
      </div>
    `);
  }

  const shadowsHtml = canShadow ? `
    <div class="prop-row">
      <span class="prop-label">Shadows</span>
      <label class="prop-checkbox-wrap" style="font-size:11px; flex:1;">
        <input type="checkbox" class="prop-checkbox" id="light-cast-shadow" ${state.shadowDesired ? 'checked' : ''} />
        Cast Shadow (${budget.enabledCount}/${budget.limit})
      </label>
    </div>
    <div class="prop-row">
      <span class="prop-label">Shadow Map</span>
      <select id="light-shadow-res" style="${fieldStyle}">
        <option value="512" ${mapSize === 512 ? 'selected' : ''}>512 × 512</option>
        <option value="1024" ${mapSize === 1024 ? 'selected' : ''}>1024 × 1024</option>
        <option value="2048" ${mapSize === 2048 ? 'selected' : ''}>2048 × 2048</option>
      </select>
    </div>
    <div class="prop-row">
      <span class="prop-label">Soft / Bias</span>
      <div style="display:flex; gap:6px; flex:1; min-width:0;">
        <input type="number" id="light-shadow-radius" aria-label="Shadow Soft Radius" min="0" max="16" step="0.2" value="${Number(state.shadowRadius).toFixed(1)}" title="Shadow Soft Radius" style="${halfStyle}" />
        <input type="number" id="light-shadow-bias" aria-label="Shadow Bias" step="0.0001" value="${Number(state.shadowBias).toFixed(4)}" title="Shadow Bias" style="${halfStyle}" />
      </div>
    </div>
    <div class="prop-row">
      <label class="prop-label" for="light-shadow-normal-bias">Normal Bias</label>
      <input type="number" id="light-shadow-normal-bias" aria-label="Shadow Normal Bias" min="0" max="1" step="0.005" value="${Number(state.shadowNormalBias ?? 0.02).toFixed(3)}" style="${fieldStyle}" />
    </div>${light.isDirectionalLight ? `
    <div class="prop-row">
      <label class="prop-label" for="light-shadow-frustum">Frustum Size (m)</label>
      <input type="number" id="light-shadow-frustum" aria-label="Directional Shadow Frustum Size" min="2" max="500" step="1" value="${Number(state.shadowFrustumSize ?? 24).toFixed(0)}" style="${fieldStyle}" />
    </div>` : ''}` : `<div class="prop-value" style="font-size:10px; opacity:0.75;">${light.isRectAreaLight ? 'Area-light shadows are not supported by Three.js WebGL (supported in Rust/WebGPU Path Tracing).' : 'This light type does not cast shadows.'}</div>`;
  section('Light — Shadows', shadowsHtml);

  const influenceText = light.isDirectionalLight
    ? `Parallel rays · intensity ${Number(state.effectiveIntensity).toFixed(2)}`
    : light.isRectAreaLight
      ? `${Number(state.width).toFixed(1)} × ${Number(state.height).toFixed(1)} m · decay references 1/2/4 m`
      : light.isPointLight || light.isSpotLight
        ? `R=${influence?.hasCutoff ? influence.range.toFixed(1) + ' m' : 'no cutoff'} · decay ${Number(state.decay).toFixed(1)}`
        : 'Global light · no range/cone overlay';
  const influenceCard = section('Light — Influence Analysis', `
    <div class="prop-row">
      <span class="prop-label">Influence</span>
      <label class="prop-checkbox-wrap" style="font-size:11px; flex:1;">
        <input type="checkbox" class="prop-checkbox" id="light-show-influence" ${light.userData?.showInfluence ? 'checked' : ''} ${canOverlay ? '' : 'disabled'} />
        Show influence overlay (default off)
      </label>
    </div>
    <div class="prop-row"><span class="prop-label">Overlay estimate</span><span class="prop-value" id="light-influence-info">${influenceText}</span></div>
    <div style="display:flex; gap:6px; margin-top:6px; flex-wrap:wrap;">
      <button type="button" id="btn-light-isolate" style="flex:1; min-width:100px; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark);">${light.userData?.lightIsolated ? 'Show All Lights' : 'Isolate Light'}</button>
      <button type="button" id="btn-light-study" style="flex:1; min-width:100px; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-accent-blue); color:#fff; border:1px solid var(--b-border-light);">Render Light Study</button>
    </div>
    <div id="light-study-status" role="status" style="margin:6px 0; font-size:11px; color:var(--b-text-secondary);">Render baseline, without-target and isolated. Environment stays active; contribution = baseline − without-target.</div>
    <div id="light-study-preview" style="display:none; gap:6px; margin-top:6px;">
      <div style="flex:1;"><div style="font-size:10px; margin-bottom:3px;">Baseline</div><img id="light-study-baseline" alt="Baseline light render" style="width:100%; border:1px solid var(--b-border-dark); border-radius:3px;" /></div>
      <div style="flex:1;"><div style="font-size:10px; margin-bottom:3px;">Isolated</div><img id="light-study-isolated" alt="Isolated light render" style="width:100%; border:1px solid var(--b-border-dark); border-radius:3px;" /></div>
    </div>
    <div class="prop-value" style="font-size:10px; opacity:0.75; margin-top:6px;">Overlay values are geometric references, not photometric measurements. Not implemented: Normalize, Diffuse/Specular/Volume factors, IES or light linking.</div>
  `);

  const updateInfluenceInfo = () => {
    const next = studio?.getLightConfiguration?.(light) || state;
    const info = studio?.getLightInfluenceInfo?.(light);
    const element = influenceCard.body.querySelector('#light-influence-info');
    if (!element) return;
    element.textContent = light.isDirectionalLight
      ? `Parallel rays · intensity ${Number(next.effectiveIntensity).toFixed(2)}`
      : light.isRectAreaLight
        ? `${Number(next.width).toFixed(1)} × ${Number(next.height).toFixed(1)} m · decay references 1/2/4 m`
        : light.isPointLight || light.isSpotLight
          ? `R=${info?.hasCutoff ? info.range.toFixed(1) + ' m' : 'no cutoff'} · decay ${Number(next.decay).toFixed(1)}`
          : 'Global light · no range/cone overlay';
  };
  const updateBrightness = () => {
    const next = studio?.getLightConfiguration?.(light) || state;
    const element = brightnessCard.body.querySelector('#light-effective-intensity');
    if (element) element.textContent = `${Number(next.effectiveIntensity).toFixed(2)} · intensity × 2^EV`;
  };
  const updateColorFields = () => {
    const next = studio?.getLightConfiguration?.(light) || state;
    const colorInput = colorCard.body.querySelector('#light-color');
    const hex = colorCard.body.querySelector('#light-color-hex');
    if (colorInput) colorInput.value = next.color;
    if (hex) hex.textContent = next.color.toUpperCase();
  };
  const notifyLightUpdate = () => {
    engine?.requestRender?.();
    updateInfluenceInfo();
    updateBrightness();
  };
  const applyLight = (patch) => {
    studio?.configureLight?.(light, { ...patch, recordHistory: false });
    notifyLightUpdate();
    updateColorFields();
  };
  const captureLight = () => studio?.captureLightEditState?.(light) || { light: studio?.getLightConfiguration?.(light) || state, shadows: [] };
  const restoreLight = (snapshot) => {
    studio?.restoreLightEditState?.(light, snapshot);
    notifyLightUpdate();
    updateColorFields();
  };
  const bind = (id, label, patchFn) => insp._bindInspectorTransaction(
    insp.contentBody.querySelector(id),
    label,
    captureLight,
    (event) => applyLight(patchFn(event)),
    restoreLight,
    { isEqual: (before, after) => JSON.stringify(before.light) === JSON.stringify(after.light) },
  );

  bind('#light-intensity', 'Light Intensity', (event) => ({ intensity: parseFloat(event.target.value) }));
  bind('#light-exposure', 'Light Exposure EV', (event) => ({ exposureEV: parseFloat(event.target.value) }));
  bind('#light-color', 'Light Color', (event) => {
    colorCard.body.querySelector('#light-temperature').value = '';
    return { color: event.target.value };
  });
  bind('#light-temperature', 'Light Temperature', (event) => ({
    temperatureK: event.target.value === '' ? null : parseFloat(event.target.value),
  }));
  bind('#light-distance', 'Light Range', (event) => ({ distance: parseFloat(event.target.value) }));
  bind('#light-decay', 'Light Decay', (event) => ({ decay: parseFloat(event.target.value) }));
  bind('#light-angle', 'Light Spot Angle', (event) => {
    const value = parseFloat(event.target.value);
    const label = insp.contentBody.querySelector('#light-angle-val');
    if (label) label.textContent = `${value.toFixed(0)}°`;
    return { spotAngleDeg: value };
  });
  bind('#light-penumbra', 'Light Spot Blend', (event) => {
    const value = parseFloat(event.target.value);
    const label = insp.contentBody.querySelector('#light-penumbra-val');
    if (label) label.textContent = value.toFixed(2);
    return { spotBlend: value };
  });
  bind('#light-radius', 'Light Radius', (event) => ({ radius: parseFloat(event.target.value) }));
  bind('#light-sun-angle', 'Sun Angle', (event) => ({ sunAngleDeg: parseFloat(event.target.value) }));
  bind('#light-area-w', 'Light Area Width', (event) => ({ width: parseFloat(event.target.value) }));
  bind('#light-area-h', 'Light Area Height', (event) => ({ height: parseFloat(event.target.value) }));
  bind('#light-target-x', 'Light Target X', (event) => ({ targetX: parseFloat(event.target.value) }));
  bind('#light-target-y', 'Light Target Y', (event) => ({ targetY: parseFloat(event.target.value) }));
  bind('#light-target-z', 'Light Target Z', (event) => ({ targetZ: parseFloat(event.target.value) }));
  bind('#light-cast-shadow', 'Light Cast Shadow', (event) => ({ castShadow: event.target.checked }));
  bind('#light-shadow-res', 'Light Shadow Map', (event) => ({ shadowMapSize: parseInt(event.target.value, 10) }));
  bind('#light-shadow-radius', 'Light Shadow Radius', (event) => ({ shadowRadius: parseFloat(event.target.value) }));
  bind('#light-shadow-bias', 'Light Shadow Bias', (event) => ({ shadowBias: parseFloat(event.target.value) }));
  bind('#light-shadow-normal-bias', 'Light Shadow Normal Bias', (event) => ({ shadowNormalBias: parseFloat(event.target.value) }));
  bind('#light-shadow-frustum', 'Light Shadow Frustum', (event) => ({ shadowFrustumSize: parseFloat(event.target.value) }));

  influenceCard.body.querySelector('#light-show-influence')?.addEventListener('change', (event) => {
    studio?.setLightInfluence?.(light, event.target.checked);
    notifyLightUpdate();
  });
  influenceCard.body.querySelector('#btn-light-isolate')?.addEventListener('click', () => {
    const enabled = !light.userData?.lightIsolated;
    studio?.isolateLight?.(light, enabled);
    const button = influenceCard.body.querySelector('#btn-light-isolate');
    if (button) button.textContent = enabled ? 'Show All Lights' : 'Isolate Light';
    engine?.requestRender?.();
  });
  influenceCard.body.querySelector('#btn-light-study')?.addEventListener('click', async () => {
    const button = influenceCard.body.querySelector('#btn-light-study');
    const status = influenceCard.body.querySelector('#light-study-status');
    button.disabled = true;
    if (status) status.textContent = 'Rendering baseline and isolated light…';
    try {
      const result = await studio.renderLightStudy(light);
      if (!result.ok) {
        if (status) status.textContent = `Light study failed: ${result.code || result.message || 'E_UNKNOWN'}`;
        return;
      }
      const preview = influenceCard.body.querySelector('#light-study-preview');
      const baseline = influenceCard.body.querySelector('#light-study-baseline');
      const isolated = influenceCard.body.querySelector('#light-study-isolated');
      if (preview) preview.style.display = 'flex';
      if (baseline) baseline.src = result.baseline.image;
      if (isolated) isolated.src = result.isolated.image;
      if (status) {
        const pct = (value) => `${(value * 100).toFixed(2)}%`;
        status.textContent = `Baseline ${pct(result.baseline.exposure.meanLuma)} · Without ${pct(result.withoutTarget.exposure.meanLuma)} · Isolated ${pct(result.isolated.exposure.meanLuma)} · Contribution ${pct(result.deltaMeanLuma)}`;
      }
    } catch (error) {
      if (status) status.textContent = `Light study failed: ${error?.message || error}`;
    } finally {
      button.disabled = false;
    }
  });

  insp.contentBody.querySelector('#btn-light-aim-origin')?.addEventListener('click', () => {
    studio?.configureLight?.(light, {
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      description: 'Inspector: Aim Light at Origin',
    });
    notifyLightUpdate();
    insp.render();
  });
}

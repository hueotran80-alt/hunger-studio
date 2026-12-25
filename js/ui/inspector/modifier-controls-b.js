/**
 * Inspector Modifier Controls — Part B: Solidify, Displace, Smooth, Randomize, Boolean, Decimate.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { escapeHtml } from '../../core/escape-html.js';

export function renderCoreModifierControlsB(insp, mesh, mod, body, onParamChange) {
  if (mod.type === 'solidify') {
    const thickness = mod.params.thickness ?? 0.05;
    const offset = mod.params.offset ?? -1.0;
    const evenThickness = mod.params.evenThickness !== false;
    const fillRim = mod.params.fillRim !== false;
    const onlyRim = !!mod.params.onlyRim;

    body.innerHTML = `
      <div class="prop-row">
        <span class="prop-label">Thickness</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-sol-thick" min="0.005" max="0.5" step="0.005" value="${thickness}" />
          <span class="prop-slider-val" id="mod-sol-thick-val">${thickness.toFixed(3)}m</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Offset</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-sol-offset" min="-1" max="1" step="0.1" value="${offset}" />
          <span class="prop-slider-val" id="mod-sol-offset-val">${offset.toFixed(1)}</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Even Thickness</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-sol-even" ${evenThickness ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Miter corner adjustment</span>
        </label>
      </div>
      <div class="prop-row">
        <span class="prop-label">Rim</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-sol-rim" ${fillRim ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Fill edge boundaries</span>
        </label>
      </div>
      <div class="prop-row">
        <span class="prop-label">Only Rim</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-sol-only-rim" ${onlyRim ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Discard shell surfaces</span>
        </label>
      </div>
    `;

    body.querySelector('#mod-sol-thick').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-sol-thick-val').textContent = `${val.toFixed(3)}m`;
      onParamChange({ thickness: val });
    });
    body.querySelector('#mod-sol-offset').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-sol-offset-val').textContent = val.toFixed(1);
      onParamChange({ offset: val });
    });
    body.querySelector('#mod-sol-even').addEventListener('change', (e) => onParamChange({ evenThickness: e.target.checked }));
    body.querySelector('#mod-sol-rim').addEventListener('change', (e) => onParamChange({ fillRim: e.target.checked }));
    body.querySelector('#mod-sol-only-rim').addEventListener('change', (e) => onParamChange({ onlyRim: e.target.checked }));
    return true;
  }

  if (mod.type === 'displace' || mod.type === 'displacement') {
    const strength = mod.params.strength ?? 0.2;
    const midlevel = mod.params.midlevel ?? 0.5;
    const scale = mod.params.scale ?? 2.0;
    const octaves = mod.params.octaves ?? 3;
    const seed = mod.params.seed ?? 0;
    const direction = mod.params.direction ?? 'normal';

    body.innerHTML = `
      <div class="prop-row">
        <span class="prop-label">Strength</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-disp-str" min="-1" max="1" step="0.02" value="${strength}" />
          <span class="prop-slider-val" id="mod-disp-str-val">${strength.toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Midlevel</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-disp-mid" min="0" max="1" step="0.05" value="${midlevel}" />
          <span class="prop-slider-val" id="mod-disp-mid-val">${midlevel.toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Scale</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-disp-scale" min="0.5" max="10" step="0.25" value="${scale}" />
          <span class="prop-slider-val" id="mod-disp-scale-val">${scale.toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Octaves</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-disp-oct" min="1" max="6" step="1" value="${octaves}" />
          <span class="prop-slider-val" id="mod-disp-oct-val">${octaves}</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Direction</span>
        <select class="prop-select" id="mod-disp-dir" style="flex:1;">
          <option value="normal" ${direction === 'normal' ? 'selected' : ''}>Normal</option>
          <option value="x" ${direction === 'x' ? 'selected' : ''}>X Axis</option>
          <option value="y" ${direction === 'y' ? 'selected' : ''}>Y Axis</option>
          <option value="z" ${direction === 'z' ? 'selected' : ''}>Z Axis</option>
        </select>
      </div>
      <div class="prop-row">
        <span class="prop-label">Seed</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-disp-seed" min="0" max="100" step="1" value="${seed}" />
          <span class="prop-slider-val" id="mod-disp-seed-val">${seed}</span>
        </div>
      </div>
    `;

    body.querySelector('#mod-disp-str').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-disp-str-val').textContent = val.toFixed(2);
      onParamChange({ strength: val });
    });
    body.querySelector('#mod-disp-mid').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-disp-mid-val').textContent = val.toFixed(2);
      onParamChange({ midlevel: val });
    });
    body.querySelector('#mod-disp-scale').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-disp-scale-val').textContent = val.toFixed(2);
      onParamChange({ scale: val });
    });
    body.querySelector('#mod-disp-oct').addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      body.querySelector('#mod-disp-oct-val').textContent = val;
      onParamChange({ octaves: val });
    });
    body.querySelector('#mod-disp-dir').addEventListener('change', (e) => onParamChange({ direction: e.target.value }));
    body.querySelector('#mod-disp-seed').addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      body.querySelector('#mod-disp-seed-val').textContent = val;
      onParamChange({ seed: val });
    });
    return true;
  }

  if (mod.type === 'smooth' || mod.type === 'relax') {
    const factor = mod.params.factor ?? 0.5;
    const iterations = mod.params.iterations ?? 1;
    const pinBoundary = mod.params.pinBoundary !== false;

    body.innerHTML = `
      <div class="prop-row">
        <span class="prop-label">Factor</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-sm-factor" min="0.05" max="1" step="0.05" value="${factor}" />
          <span class="prop-slider-val" id="mod-sm-factor-val">${factor.toFixed(2)}</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Repeat</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-sm-iter" min="1" max="10" step="1" value="${iterations}" />
          <span class="prop-slider-val" id="mod-sm-iter-val">${iterations}</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Pin Boundary</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-sm-pin" ${pinBoundary ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Preserve mesh border edges</span>
        </label>
      </div>
    `;

    body.querySelector('#mod-sm-factor').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-sm-factor-val').textContent = val.toFixed(2);
      onParamChange({ factor: val });
    });
    body.querySelector('#mod-sm-iter').addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      body.querySelector('#mod-sm-iter-val').textContent = val;
      onParamChange({ iterations: val });
    });
    body.querySelector('#mod-sm-pin').addEventListener('change', (e) => onParamChange({ pinBoundary: e.target.checked }));
    return true;
  }

  if (mod.type === 'randomize') {
    const amount = mod.params.amount ?? 0.05;
    const seed = mod.params.seed ?? 42;
    const normalOnly = !!mod.params.normalOnly;

    body.innerHTML = `
      <div class="prop-row">
        <span class="prop-label">Amount</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-rnd-amt" min="0.005" max="0.3" step="0.005" value="${amount}" />
          <span class="prop-slider-val" id="mod-rnd-amt-val">${amount.toFixed(3)}m</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Normal Only</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-rnd-norm" ${normalOnly ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Displace along vertex normals</span>
        </label>
      </div>
      <div class="prop-row">
        <span class="prop-label">Seed</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-rnd-seed" min="0" max="100" step="1" value="${seed}" />
          <span class="prop-slider-val" id="mod-rnd-seed-val">${seed}</span>
        </div>
      </div>
    `;

    body.querySelector('#mod-rnd-amt').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-rnd-amt-val').textContent = `${val.toFixed(3)}m`;
      onParamChange({ amount: val });
    });
    body.querySelector('#mod-rnd-norm').addEventListener('change', (e) => onParamChange({ normalOnly: e.target.checked }));
    body.querySelector('#mod-rnd-seed').addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      body.querySelector('#mod-rnd-seed-val').textContent = val;
      onParamChange({ seed: val });
    });
    return true;
  }

  const modType = (mod.type || '').toLowerCase();
  if (modType === 'boolean' || modType === 'bool') {
    const p = {
      operation: 'difference',
      operandType: 'primitive',
      targetId: '',
      targetName: '',
      cutterDisplay: 'wire',
      cutterPrimitive: 'box',
      cutterSize: 1.0,
      cutterOffset: { x: 0.45, y: 0.45, z: 0.45 },
      cutterRotation: { x: 0, y: 0, z: 0 },
      ...(mod.params || {})
    };

    const allObjs = typeof insp.sceneManager?.getAllObjects === 'function'
      ? insp.sceneManager.getAllObjects()
      : Array.from(insp.sceneManager?.objects?.values() || []);
    const candidates = allObjs.filter((o) =>
      o && o !== mesh && o.isMesh && !o.userData?.isSystemObject && !o.userData?.isGizmo
    );

    const targetOptions = candidates.map((o) => {
      const id = o.userData?.id || o.uuid;
      const selected = (p.targetId && (p.targetId === id || p.targetId === o.uuid)) ||
        (p.targetName && p.targetName === o.name);
      return `<option value="${escapeHtml(id)}" ${selected ? 'selected' : ''}>${escapeHtml(o.name || id)}</option>`;
    }).join('');

    const isObj = p.operandType === 'object';
    const off = p.cutterOffset || { x: 0.45, y: 0.45, z: 0.45 };
    const rot = p.cutterRotation || { x: 0, y: 0, z: 0 };

    body.innerHTML = `
      <div class="modifier-param-row">
        <span class="modifier-param-label">Operation</span>
        <select class="modifier-select" id="mod-bool-op">
          <option value="difference" ${p.operation === 'difference' || p.operation === 'subtract' ? 'selected' : ''}>Difference</option>
          <option value="union" ${p.operation === 'union' ? 'selected' : ''}>Union</option>
          <option value="intersect" ${p.operation === 'intersect' ? 'selected' : ''}>Intersect</option>
        </select>
      </div>
      <div class="modifier-param-row">
        <span class="modifier-param-label">Operand Type</span>
        <select class="modifier-select" id="mod-bool-operand">
          <option value="object" ${isObj ? 'selected' : ''}>Object (Live Cutter)</option>
          <option value="primitive" ${!isObj ? 'selected' : ''}>Parametric Primitive</option>
        </select>
      </div>
      <div id="mod-bool-object-box" style="display:${isObj ? 'block' : 'none'}">
        <div class="modifier-param-row">
          <span class="modifier-param-label">Cutter Object</span>
          <select class="modifier-select" id="mod-bool-target">
            <option value="">-- Select Cutter Mesh --</option>
            ${targetOptions}
          </select>
        </div>
        <div class="modifier-param-row">
          <span class="modifier-param-label">Cutter Display</span>
          <select class="modifier-select" id="mod-bool-display">
            <option value="wire" ${p.cutterDisplay === 'wire' ? 'selected' : ''}>Wire</option>
            <option value="bounds" ${p.cutterDisplay === 'bounds' ? 'selected' : ''}>Bounds</option>
            <option value="solid" ${p.cutterDisplay === 'solid' ? 'selected' : ''}>Solid</option>
            <option value="hidden" ${p.cutterDisplay === 'hidden' ? 'selected' : ''}>Hidden</option>
          </select>
        </div>
      </div>
      <div id="mod-bool-prim-box" style="display:${!isObj ? 'block' : 'none'}">
        <div class="modifier-param-row">
          <span class="modifier-param-label">Cutter Shape</span>
          <select class="modifier-select" id="mod-bool-prim">
            <option value="box" ${p.cutterPrimitive === 'box' ? 'selected' : ''}>Box</option>
            <option value="cylinder" ${p.cutterPrimitive === 'cylinder' ? 'selected' : ''}>Cylinder</option>
            <option value="sphere" ${p.cutterPrimitive === 'sphere' ? 'selected' : ''}>Sphere</option>
          </select>
        </div>
        <div class="modifier-param-row">
          <span class="modifier-param-label">Cutter Size</span>
          <input type="range" class="modifier-range" id="mod-bool-size" min="0.1" max="5.0" step="0.05" value="${Number(p.cutterSize ?? 1)}">
          <span class="modifier-param-val" id="mod-bool-size-val">${Number(p.cutterSize ?? 1).toFixed(2)}</span>
        </div>
        <div class="modifier-param-row">
          <span class="modifier-param-label">Offset XYZ</span>
          <div style="display:flex;gap:4px;flex:1">
            <input type="number" step="0.05" class="modifier-num-input" id="mod-bool-off-x" value="${Number(off.x ?? 0)}" style="width:100%">
            <input type="number" step="0.05" class="modifier-num-input" id="mod-bool-off-y" value="${Number(off.y ?? 0)}" style="width:100%">
            <input type="number" step="0.05" class="modifier-num-input" id="mod-bool-off-z" value="${Number(off.z ?? 0)}" style="width:100%">
          </div>
        </div>
        <div class="modifier-param-row">
          <span class="modifier-param-label">Rotate Deg</span>
          <div style="display:flex;gap:4px;flex:1">
            <input type="number" step="5" class="modifier-num-input" id="mod-bool-rot-x" value="${Number(rot.x ?? 0)}" style="width:100%">
            <input type="number" step="5" class="modifier-num-input" id="mod-bool-rot-y" value="${Number(rot.y ?? 0)}" style="width:100%">
            <input type="number" step="5" class="modifier-num-input" id="mod-bool-rot-z" value="${Number(rot.z ?? 0)}" style="width:100%">
          </div>
        </div>
      </div>
    `;

    body.querySelector('#mod-bool-op').addEventListener('change', (e) => onParamChange({ operation: e.target.value }));
    body.querySelector('#mod-bool-operand').addEventListener('change', (e) => {
      const nextOpType = e.target.value;
      const objBox = body.querySelector('#mod-bool-object-box');
      const primBox = body.querySelector('#mod-bool-prim-box');
      if (objBox) objBox.style.display = nextOpType === 'object' ? 'block' : 'none';
      if (primBox) primBox.style.display = nextOpType === 'object' ? 'none' : 'block';
      onParamChange({ operandType: nextOpType });
    });
    body.querySelector('#mod-bool-target').addEventListener('change', (e) => {
      const id = e.target.value;
      const chosen = candidates.find((o) => (o.userData?.id || o.uuid) === id);
      onParamChange({ operandType: 'object', targetId: id, targetName: chosen?.name || '' });
    });
    body.querySelector('#mod-bool-display').addEventListener('change', (e) => onParamChange({ cutterDisplay: e.target.value }));
    body.querySelector('#mod-bool-prim').addEventListener('change', (e) => onParamChange({ cutterPrimitive: e.target.value }));
    body.querySelector('#mod-bool-size').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-bool-size-val').textContent = val.toFixed(2);
      onParamChange({ cutterSize: val });
    });
    const emitVecChange = (prefix, field) => {
      const vx = parseFloat(body.querySelector(`#${prefix}-x`)?.value || 0) || 0;
      const vy = parseFloat(body.querySelector(`#${prefix}-y`)?.value || 0) || 0;
      const vz = parseFloat(body.querySelector(`#${prefix}-z`)?.value || 0) || 0;
      onParamChange({ [field]: { x: vx, y: vy, z: vz } });
    };
    ['x', 'y', 'z'].forEach((ax) => {
      body.querySelector(`#mod-bool-off-${ax}`)?.addEventListener('change', () => emitVecChange('mod-bool-off', 'cutterOffset'));
      body.querySelector(`#mod-bool-rot-${ax}`)?.addEventListener('change', () => emitVecChange('mod-bool-rot', 'cutterRotation'));
    });
    return true;
  }

  if (modType === 'decimate') {
    const p = { mode: 'collapse', ratio: 0.5, angleLimit: 5.0, iterations: 1, ...(mod.params || {}) };
    const mode = String(p.mode || 'collapse').toLowerCase();

    body.innerHTML = `
      <div class="modifier-param-row">
        <span class="modifier-param-label">Mode</span>
        <select class="modifier-select" id="mod-dec-mode">
          <option value="collapse" ${mode === 'collapse' ? 'selected' : ''}>Collapse</option>
          <option value="planar" ${mode === 'planar' ? 'selected' : ''}>Planar</option>
          <option value="unsubdivide" ${mode === 'unsubdivide' ? 'selected' : ''}>Un-Subdivide</option>
        </select>
      </div>
      <div class="modifier-param-row" id="mod-dec-collapse-row" style="display:${mode === 'collapse' ? 'flex' : 'none'}">
        <span class="modifier-param-label">Ratio</span>
        <input type="range" class="modifier-range" id="mod-dec-ratio" min="0.05" max="1.0" step="0.01" value="${Number(p.ratio ?? 0.5)}">
        <span class="modifier-param-val" id="mod-dec-ratio-val">${Number(p.ratio ?? 0.5).toFixed(2)}</span>
      </div>
      <div class="modifier-param-row" id="mod-dec-planar-row" style="display:${mode === 'planar' ? 'flex' : 'none'}">
        <span class="modifier-param-label">Angle Limit</span>
        <input type="range" class="modifier-range" id="mod-dec-angle" min="0.5" max="45" step="0.5" value="${Number(p.angleLimit ?? 5)}">
        <span class="modifier-param-val" id="mod-dec-angle-val">${Number(p.angleLimit ?? 5).toFixed(1)}°</span>
      </div>
      <div class="modifier-param-row" id="mod-dec-unsub-row" style="display:${mode === 'unsubdivide' ? 'flex' : 'none'}">
        <span class="modifier-param-label">Iterations</span>
        <input type="range" class="modifier-range" id="mod-dec-iter" min="1" max="5" step="1" value="${Number(p.iterations ?? 1)}">
        <span class="modifier-param-val" id="mod-dec-iter-val">${Number(p.iterations ?? 1)}</span>
      </div>
    `;

    body.querySelector('#mod-dec-mode').addEventListener('change', (e) => {
      const m = e.target.value;
      body.querySelector('#mod-dec-collapse-row').style.display = m === 'collapse' ? 'flex' : 'none';
      body.querySelector('#mod-dec-planar-row').style.display = m === 'planar' ? 'flex' : 'none';
      body.querySelector('#mod-dec-unsub-row').style.display = m === 'unsubdivide' ? 'flex' : 'none';
      onParamChange({ mode: m });
    });
    body.querySelector('#mod-dec-ratio').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-dec-ratio-val').textContent = val.toFixed(2);
      onParamChange({ ratio: val });
    });
    body.querySelector('#mod-dec-angle').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-dec-angle-val').textContent = `${val.toFixed(1)}°`;
      onParamChange({ angleLimit: val });
    });
    body.querySelector('#mod-dec-iter').addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      body.querySelector('#mod-dec-iter-val').textContent = val;
      onParamChange({ iterations: val });
    });
    return true;
  }

  return false;
}

/**
 * Inspector Modifier Controls — Part Pro: Screw, Weighted Normal, Pro Modifiers.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { escapeHtml } from '../../core/escape-html.js';

export function renderScrewModifierControls(body, mod, onParamChange) {
  const p = {
    axis: 'Y',
    angleDeg: 360,
    steps: 16,
    screwOffset: 0.0,
    radiusOffset: 0.5,
    iterations: 1,
    flipNormals: false,
    ...(mod.params || {})
  };
  const axis = String(p.axis || 'Y').toUpperCase();

  body.innerHTML = `
    <div class="modifier-param-row">
      <span class="modifier-param-label">Axis</span>
      <select class="modifier-select" id="mod-screw-axis">
        <option value="Y" ${axis === 'Y' ? 'selected' : ''}>Y Axis</option>
        <option value="Z" ${axis === 'Z' ? 'selected' : ''}>Z Axis</option>
        <option value="X" ${axis === 'X' ? 'selected' : ''}>X Axis</option>
      </select>
    </div>
    <div class="modifier-param-row">
      <span class="modifier-param-label">Angle</span>
      <input type="range" class="modifier-range" id="mod-screw-angle" min="15" max="360" step="5" value="${Number(p.angleDeg ?? 360)}">
      <span class="modifier-param-val" id="mod-screw-angle-val">${Number(p.angleDeg ?? 360)}°</span>
    </div>
    <div class="modifier-param-row">
      <span class="modifier-param-label">Steps</span>
      <input type="range" class="modifier-range" id="mod-screw-steps" min="4" max="64" step="1" value="${Number(p.steps ?? 16)}">
      <span class="modifier-param-val" id="mod-screw-steps-val">${Number(p.steps ?? 16)}</span>
    </div>
    <div class="modifier-param-row">
      <span class="modifier-param-label">Screw Offset</span>
      <input type="range" class="modifier-range" id="mod-screw-offset" min="-5" max="5" step="0.05" value="${Number(p.screwOffset ?? 0)}">
      <span class="modifier-param-val" id="mod-screw-offset-val">${Number(p.screwOffset ?? 0).toFixed(2)}</span>
    </div>
    <div class="modifier-param-row">
      <span class="modifier-param-label">Radial Offset</span>
      <input type="range" class="modifier-range" id="mod-screw-radius" min="0" max="3" step="0.05" value="${Number(p.radiusOffset ?? 0.5)}">
      <span class="modifier-param-val" id="mod-screw-radius-val">${Number(p.radiusOffset ?? 0.5).toFixed(2)}</span>
    </div>
    <div class="modifier-param-row">
      <span class="modifier-param-label">Iterations</span>
      <input type="range" class="modifier-range" id="mod-screw-iter" min="1" max="8" step="1" value="${Number(p.iterations ?? 1)}">
      <span class="modifier-param-val" id="mod-screw-iter-val">${Number(p.iterations ?? 1)}</span>
    </div>
    <label class="modifier-check-row">
      <input type="checkbox" id="mod-screw-flip" ${p.flipNormals ? 'checked' : ''}>
      <span>Flip Normals</span>
    </label>
  `;

  body.querySelector('#mod-screw-axis').addEventListener('change', (e) => onParamChange({ axis: e.target.value }));
  body.querySelector('#mod-screw-angle').addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    body.querySelector('#mod-screw-angle-val').textContent = `${val}°`;
    onParamChange({ angleDeg: val });
  });
  body.querySelector('#mod-screw-steps').addEventListener('input', (e) => {
    const val = parseInt(e.target.value, 10);
    body.querySelector('#mod-screw-steps-val').textContent = val;
    onParamChange({ steps: val });
  });
  body.querySelector('#mod-screw-offset').addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    body.querySelector('#mod-screw-offset-val').textContent = val.toFixed(2);
    onParamChange({ screwOffset: val });
  });
  body.querySelector('#mod-screw-radius').addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    body.querySelector('#mod-screw-radius-val').textContent = val.toFixed(2);
    onParamChange({ radiusOffset: val });
  });
  body.querySelector('#mod-screw-iter').addEventListener('input', (e) => {
    const val = parseInt(e.target.value, 10);
    body.querySelector('#mod-screw-iter-val').textContent = val;
    onParamChange({ iterations: val });
  });
  body.querySelector('#mod-screw-flip').addEventListener('change', (e) => {
    onParamChange({ flipNormals: Boolean(e.target.checked) });
  });
}

export function renderWeightedNormalModifierControls(body, mod, onParamChange) {
  const p = {
    mode: 'face_area_and_angle',
    weight: 50,
    keepSharp: true,
    thresholdDeg: 45,
    ...(mod.params || {})
  };

  body.innerHTML = `
    <div class="modifier-param-row">
      <span class="modifier-param-label">Weighting Mode</span>
      <select class="modifier-select" id="mod-wn-mode">
        <option value="face_area_and_angle" ${p.mode === 'face_area_and_angle' ? 'selected' : ''}>Face Area &amp; Angle</option>
        <option value="face_area" ${p.mode === 'face_area' ? 'selected' : ''}>Face Area</option>
        <option value="corner_angle" ${p.mode === 'corner_angle' ? 'selected' : ''}>Corner Angle</option>
      </select>
    </div>
    <div class="modifier-param-row">
      <span class="modifier-param-label">Weight</span>
      <input type="range" class="modifier-range" id="mod-wn-weight" min="1" max="100" step="1" value="${Number(p.weight ?? 50)}">
      <span class="modifier-param-val" id="mod-wn-weight-val">${Number(p.weight ?? 50)}</span>
    </div>
    <div class="modifier-param-row">
      <span class="modifier-param-label">Sharp Threshold</span>
      <input type="range" class="modifier-range" id="mod-wn-thresh" min="0" max="89" step="1" value="${Number(p.thresholdDeg ?? 45)}">
      <span class="modifier-param-val" id="mod-wn-thresh-val">${Number(p.thresholdDeg ?? 45)}°</span>
    </div>
    <label class="modifier-check-row">
      <input type="checkbox" id="mod-wn-keepsharp" ${p.keepSharp !== false ? 'checked' : ''}>
      <span>Keep Sharp Edges</span>
    </label>
  `;

  body.querySelector('#mod-wn-mode').addEventListener('change', (e) => onParamChange({ mode: e.target.value }));
  body.querySelector('#mod-wn-weight').addEventListener('input', (e) => {
    const val = parseInt(e.target.value, 10);
    body.querySelector('#mod-wn-weight-val').textContent = val;
    onParamChange({ weight: val });
  });
  body.querySelector('#mod-wn-thresh').addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    body.querySelector('#mod-wn-thresh-val').textContent = `${val}°`;
    onParamChange({ thresholdDeg: val });
  });
  body.querySelector('#mod-wn-keepsharp').addEventListener('change', (e) => {
    onParamChange({ keepSharp: Boolean(e.target.checked) });
  });
}

export function renderProModifierControls(insp, body, mod, hostMesh, onParamChange) {
  const p = { ...(mod.params || {}) };
  const t = (mod.type || '').toLowerCase();
  const allObjs = typeof insp.sceneManager?.getAllObjects === 'function'
    ? insp.sceneManager.getAllObjects()
    : Array.from(insp.sceneManager?.objects?.values() || []);
  const targetCandidates = allObjs.filter((o) =>
    o && o !== hostMesh && o.isMesh && !o.userData?.isHelper && !o.userData?.isSystemObject
  );

  const addSelectRow = (label, key, opts) => {
    const row = document.createElement('div');
    row.className = 'modifier-param-row';
    row.innerHTML = `<span class="modifier-param-label">${label}</span><select class="modifier-select">${opts.map(([val, text]) => `<option value="${val}" ${String(p[key]) === String(val) ? 'selected' : ''}>${text}</option>`).join('')}</select>`;
    row.querySelector('select').addEventListener('change', (e) => onParamChange({ [key]: e.target.value }));
    body.appendChild(row);
  };

  const addRangeRow = (label, key, min, max, step, suf = '') => {
    const val = Number(p[key] ?? min);
    const row = document.createElement('div');
    row.className = 'modifier-param-row';
    row.innerHTML = `<span class="modifier-param-label">${label}</span><input type="range" class="modifier-range" min="${min}" max="${max}" step="${step}" value="${val}"><span class="modifier-param-val">${val}${suf}</span>`;
    const inp = row.querySelector('input');
    const disp = row.querySelector('.modifier-param-val');
    inp.addEventListener('input', (e) => {
      const next = step >= 1 ? parseInt(e.target.value, 10) : parseFloat(e.target.value);
      disp.textContent = `${next}${suf}`;
      onParamChange({ [key]: next });
    });
    body.appendChild(row);
  };

  const addCheckRow = (label, key) => {
    const row = document.createElement('label');
    row.className = 'modifier-check-row';
    row.innerHTML = `<input type="checkbox" ${p[key] ? 'checked' : ''}><span>${escapeHtml(label)}</span>`;
    row.querySelector('input').addEventListener('change', (e) => onParamChange({ [key]: Boolean(e.target.checked) }));
    body.appendChild(row);
  };

  const addTargetPicker = (filterFn = () => true) => {
    const list = targetCandidates.filter(filterFn);
    const row = document.createElement('div');
    row.className = 'modifier-param-row';
    row.innerHTML = `<span class="modifier-param-label">Target</span><select class="modifier-select"><option value="">-- Pick Object --</option>${list.map((o) => {
      const id = o.userData?.id || o.uuid;
      return `<option value="${escapeHtml(id)}" ${(p.targetId === id || p.targetName === o.name) ? 'selected' : ''}>${escapeHtml(o.name || id)}</option>`;
    }).join('')}</select>`;
    row.querySelector('select').addEventListener('change', (e) => {
      const id = e.target.value;
      const chosen = list.find((o) => (o.userData?.id || o.uuid) === id);
      onParamChange({ targetId: id, targetName: chosen?.name || '' });
    });
    body.appendChild(row);
  };

  body.innerHTML = '';
  if (t === 'shrinkwrap') {
    addTargetPicker();
    addSelectRow('Wrap Mode', 'mode', [['nearest_surface', 'Nearest Surface'], ['project_normal', 'Project Normal'], ['project_axis', 'Project Axis']]);
    addRangeRow('Offset', 'offset', -0.5, 0.5, 0.01, 'm');
  } else if (t === 'curve') {
    addTargetPicker((o) => Boolean(o.userData?.curveData));
    addSelectRow('Deform Axis', 'deformAxis', [['x', 'X'], ['y', 'Y'], ['z', 'Z']]);
    addCheckRow('Stretch to Curve Bounds', 'stretch');
  } else if (t === 'lattice') {
    addSelectRow('Deform Preset', 'preset', [['taper_top', 'Taper Top'], ['shear_x', 'Shear X'], ['arch_y', 'Arch Y'], ['none', 'Neutral Cage']]);
    addRangeRow('Strength', 'strength', -1.5, 1.5, 0.05);
    addRangeRow('Res U', 'resU', 2, 5, 1);
    addRangeRow('Res V', 'resV', 2, 5, 1);
  } else if (t === 'skin') {
    addRangeRow('Thickness', 'thickness', 0.02, 0.8, 0.01, 'm');
    addRangeRow('Radial Segs', 'radialSegments', 4, 16, 1);
  } else if (t === 'remesh') {
    addSelectRow('Mode', 'mode', [['voxel', 'Voxel (Surface-Nets)'], ['blocks', 'Blocks (Minecraft)'], ['sharp', 'Sharp Voxel']]);
    addRangeRow('Voxel Size', 'voxelSize', 0.03, 0.8, 0.01, 'm');
    addRangeRow('Smooth Iter', 'smoothIterations', 0, 6, 1);
  } else if (t === 'weld') {
    addRangeRow('Distance', 'distance', 0.0005, 0.25, 0.001, 'm');
  } else if (t === 'simple_deform' || t === 'simpledeform') {
    addSelectRow('Mode', 'mode', [['twist', 'Twist'], ['bend', 'Bend'], ['taper', 'Taper'], ['stretch', 'Stretch']]);
    addSelectRow('Axis', 'axis', [['x', 'X'], ['y', 'Y'], ['z', 'Z']]);
    addRangeRow('Angle', 'angleDeg', -360, 360, 5, '°');
    addRangeRow('Factor', 'factor', -1.5, 2.0, 0.05);
  } else if (t === 'cast') {
    addSelectRow('Shape', 'shape', [['sphere', 'Sphere'], ['cylinder', 'Cylinder'], ['cuboid', 'Cuboid']]);
    addRangeRow('Factor', 'factor', 0.0, 1.5, 0.05);
    addRangeRow('Radius (0=Auto)', 'radius', 0.0, 5.0, 0.05, 'm');
  } else if (t === 'wave') {
    addRangeRow('Height', 'height', -1.0, 1.0, 0.02, 'm');
    addRangeRow('Width', 'width', 0.2, 4.0, 0.05, 'm');
    addRangeRow('Phase', 'phase', -6.28, 6.28, 0.1);
    addCheckRow('Motion X', 'motionX');
    addCheckRow('Motion Z', 'motionZ');
  } else if (t === 'data_transfer' || t === 'datatransfer') {
    addTargetPicker();
    addCheckRow('Transfer Normals', 'transferNormals');
    addCheckRow('Transfer UVs', 'transferUVs');
    addCheckRow('Transfer Vertex Colors', 'transferColors');
    addRangeRow('Mix Factor', 'mixFactor', 0.0, 1.0, 0.05);
  } else if (t === 'multires') {
    addRangeRow('Levels Viewport', 'levels', 0, 4, 1);
    addRangeRow('Render', 'renderLevels', 0, 4, 1);
  }
}

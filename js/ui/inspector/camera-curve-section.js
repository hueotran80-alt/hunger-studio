/**
 * Inspector Camera Optics/View & Curve/3D-Text Sections.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { rebuildCurveMesh, convertCurveToMesh } from '../../core/curve-objects.js';

export function renderCameraSection(insp, entry) {
  const cam = entry?.camera;
  if (!cam) return;
  const cm = window.cameraManager;
  const studio = window.studio;
  const optics = studio?.getCameraConfiguration?.(entry.group) || cm?.getOptics?.(entry) || {
    sensorWidthMm: 36,
    sensorHeightMm: 24,
    sensorFit: 'vertical',
    focalLengthMm: 25.5,
    shiftX: 0,
    shiftY: 0,
    focusDistance: 5,
    apertureFstop: 0,
    dofEnabled: false,
    frameFillRatio: 0.8,
    near: cam.near,
    far: cam.far,
  };
  const focal = optics.focalLengthMm;
  const isActive = cm?.getActiveCameraObject() === entry.group;
  const looking = cm?.lookingThrough === entry.group;
  const fieldStyle = 'flex:1; min-width:0; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:2px 5px; font-size:11px; border-radius:3px;';
  const halfStyle = 'width:50%; min-width:0; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); padding:2px 5px; font-size:11px; border-radius:3px;';
  const section = (title, html) => {
    const card = insp.createCard(title, true);
    card.body.innerHTML = html;
    insp.contentBody.appendChild(card.card);
    return card;
  };

  const ortho = cam.isOrthographicCamera;
  const lensCard = ortho ? section('Camera — Orthographic',
    `<div class="prop-row">Frame ${(cam.right-cam.left).toPrecision(4)} × ${(cam.top-cam.bottom).toPrecision(4)}</div>`)
    : section('Camera — Lens / Sensor', `
    <div class="prop-row">
      <span class="prop-label">Lens (mm)</span>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="cam-lens" min="8" max="300" step="1" value="${focal.toFixed(0)}" />
        <span class="prop-slider-val" id="cam-lens-val">${focal.toFixed(0)} mm</span>
      </div>
    </div>
    <div class="prop-row"><span class="prop-label">Field of View</span><span class="prop-value" id="cam-fov-val">${cam.fov.toFixed(1)}°</span></div>
    <div class="prop-row">
      <span class="prop-label">Sensor W × H (mm)</span>
      <div style="display:flex; gap:6px; flex:1; min-width:0;">
        <input type="number" id="cam-sensor-w" min="1" max="100" step="0.1" value="${optics.sensorWidthMm}" style="${halfStyle}" />
        <input type="number" id="cam-sensor-h" min="1" max="100" step="0.1" value="${optics.sensorHeightMm}" style="${halfStyle}" />
      </div>
    </div>
    <div class="prop-row">
      <span class="prop-label">Sensor Fit</span>
      <select id="cam-sensor-fit" style="${fieldStyle}">
        <option value="vertical" ${optics.sensorFit === 'vertical' ? 'selected' : ''}>Vertical</option>
        <option value="horizontal" ${optics.sensorFit === 'horizontal' ? 'selected' : ''}>Horizontal</option>
        <option value="auto" ${optics.sensorFit === 'auto' ? 'selected' : ''}>Auto</option>
      </select>
    </div>
  `);

  if (!ortho) section('Camera — Shift / Composition', `
    <div class="prop-row">
      <span class="prop-label">Shift X × Y</span>
      <div style="display:flex; gap:6px; flex:1; min-width:0;">
        <input type="number" id="cam-shift-x" min="-1" max="1" step="0.01" value="${optics.shiftX}" style="${halfStyle}" />
        <input type="number" id="cam-shift-y" min="-1" max="1" step="0.01" value="${optics.shiftY}" style="${halfStyle}" />
      </div>
    </div>
    <div class="prop-row">
      <span class="prop-label">Frame Fill</span>
      <div class="prop-slider-wrap">
        <input type="range" class="prop-slider" id="cam-frame-fill" min="0.3" max="0.95" step="0.01" value="${optics.frameFillRatio}" />
        <span class="prop-slider-val" id="cam-frame-fill-val">${Math.round(optics.frameFillRatio * 100)}%</span>
      </div>
    </div>
    <div class="prop-value" style="font-size:10px; opacity:0.75;">Thirds/golden-ratio guides are not implemented; use captured-frame review.</div>
  `);

  if (!ortho) section('Camera — Focus / DOF', `
    <div class="prop-row">
      <span class="prop-label">Focus Distance (m)</span>
      <input type="number" id="cam-focus" min="0.01" max="10000" step="0.1" value="${optics.focusDistance}" style="${fieldStyle}" />
    </div>
    <div class="prop-row">
      <span class="prop-label">Aperture f-stop</span>
      <input type="number" id="cam-fstop" min="0" max="64" step="0.1" value="${optics.apertureFstop}" style="${fieldStyle}" />
    </div>
    <div class="prop-row">
      <span class="prop-label">Depth of Field</span>
      <label class="prop-checkbox-wrap" style="font-size:11px; flex:1;">
        <input type="checkbox" class="prop-checkbox" id="cam-dof" ${optics.dofEnabled ? 'checked' : ''} />
        Enable Bokeh DOF
      </label>
    </div>
    <div class="prop-value" style="font-size:10px; opacity:0.75;">Raster Bokeh and path-tracer aperture/focus are not physically identical across engines.</div>
  `);

  section('Camera — Clip', `
    <div class="prop-row">
      <span class="prop-label">Clip Start</span>
      <input type="number" id="cam-clip-near" step="0.01" min="0.001" value="${cam.near}" style="${fieldStyle}" />
    </div>
    <div class="prop-row">
      <span class="prop-label">Clip End</span>
      <input type="number" id="cam-clip-far" step="1" min="1" value="${cam.far}" style="${fieldStyle}" />
    </div>
  `);

  const viewCard = section('Camera — View', `
    <div class="prop-row">
      <span class="prop-label">Lock to View</span>
      <label class="prop-checkbox-wrap" style="font-size:11px; flex:1;">
        <input type="checkbox" class="prop-checkbox" id="cam-lock-view" ${cm?.lockToView ? 'checked' : ''} />
        Lock Camera to View
      </label>
    </div>
    <div style="display:flex; gap:6px; margin-top:8px; flex-wrap:wrap;">
      <button id="btn-cam-active" style="flex:1; min-width:90px; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:${isActive ? 'var(--b-accent-blue)' : 'var(--b-bg-input)'}; color:${isActive ? '#fff' : 'var(--b-text-secondary)'}; border:1px solid ${isActive ? 'var(--b-accent-blue)' : 'var(--b-border-dark)'};" ${isActive ? 'disabled' : ''}>${isActive ? '✓ Active Camera' : 'Set Active'}</button>
      <button id="btn-cam-look" style="flex:1; min-width:90px; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:${looking ? 'rgba(220,38,38,0.18)' : 'var(--b-bg-input)'}; color:${looking ? 'var(--status-danger, #f87171)' : 'var(--b-text-secondary)'}; border:1px solid ${looking ? 'var(--status-danger, #dc2626)' : 'var(--b-border-dark)'};">${looking ? 'Exit Camera View' : 'Look Through (0)'}</button>
    </div>
    <div style="display:flex; gap:6px; margin-top:6px;">
      <button id="btn-cam-frame" style="flex:1; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-bg-input); color:var(--b-text-secondary); border:1px solid var(--b-border-dark);">Frame Selected</button>
      <button id="btn-cam-align-view" style="flex:1; padding:4px 8px; font-size:11px; border-radius:3px; cursor:pointer; background:var(--b-bg-input); color:var(--b-text-secondary); border:1px solid var(--b-border-dark);" title="Snap camera to active 3D viewport view (Ctrl+Alt+0)">Align to View</button>
    </div>
  `);

  if (ortho) viewCard.body.querySelector('#btn-cam-frame')?.remove();
  const refresh = () => insp.render();
  const updateFovLabels = () => {
    const next = studio?.getCameraConfiguration?.(entry.group) || cm?.getOptics?.(entry);
    const lensVal = lensCard.body.querySelector('#cam-lens-val');
    const fovVal = lensCard.body.querySelector('#cam-fov-val');
    if (lensVal && next) lensVal.textContent = `${next.focalLengthMm.toFixed(0)} mm`;
    if (fovVal) fovVal.textContent = `${cam.fov.toFixed(1)}°`;
  };
  const applyOptics = (patch) => {
    if (studio?.configureCamera) studio.configureCamera(entry.group, { ...patch, recordHistory: false });
    else cm?.applyOptics?.(entry, patch);
    updateFovLabels();
  };
  const captureCamera = () => studio?.getCameraConfiguration?.(entry.group) || { ...optics, near: cam.near, far: cam.far };
  const restoreCamera = (state) => {
    if (studio?.configureCamera) studio.configureCamera(entry.group, { ...state, recordHistory: false });
    else {
      cm?.applyOptics?.(entry, state, false);
      cam.near = state.near;
      cam.far = state.far;
      cam.updateProjectionMatrix();
    }
    updateFovLabels();
  };
  const bind = (id, label, patchFn) => insp._bindInspectorTransaction(
    lensCard.body.querySelector(id) || insp.contentBody.querySelector(id),
    label,
    captureCamera,
    (event) => applyOptics(patchFn(event)),
    restoreCamera,
  );

  viewCard.body.querySelector('#cam-lock-view')?.addEventListener('change', (event) => {
    cm?.setLockToView?.(event.target.checked);
  });
  viewCard.body.querySelector('#btn-cam-align-view')?.addEventListener('click', () => {
    cm?.alignActiveCameraToView?.(entry.group);
    insp.updateTransformFields?.();
    refresh();
  });
  viewCard.body.querySelector('#btn-cam-active')?.addEventListener('click', () => {
    cm?.setActiveCamera(entry.group);
    refresh();
  });
  viewCard.body.querySelector('#btn-cam-look')?.addEventListener('click', () => {
    cm?.toggleViewCamera(entry.group);
    refresh();
  });
  viewCard.body.querySelector('#btn-cam-frame')?.addEventListener('click', () => {
    const state = captureCamera();
    cm?.frameSelection(entry, null, { fillRatio: state.frameFillRatio });
    refresh();
  });

  if (!ortho) {
    bind('#cam-lens', 'Camera Lens', (event) => ({ focalLengthMm: parseFloat(event.target.value) }));
    bind('#cam-sensor-w', 'Camera Sensor Width', (event) => ({ sensorWidthMm: parseFloat(event.target.value) }));
    bind('#cam-sensor-h', 'Camera Sensor Height', (event) => ({ sensorHeightMm: parseFloat(event.target.value) }));
    bind('#cam-sensor-fit', 'Camera Sensor Fit', (event) => ({ sensorFit: event.target.value }));
    bind('#cam-shift-x', 'Camera Shift X', (event) => ({ shiftX: parseFloat(event.target.value) }));
    bind('#cam-shift-y', 'Camera Shift Y', (event) => ({ shiftY: parseFloat(event.target.value) }));
    bind('#cam-focus', 'Camera Focus Distance', (event) => ({ focusDistance: parseFloat(event.target.value) }));
    bind('#cam-fstop', 'Camera Aperture', (event) => ({ apertureFstop: parseFloat(event.target.value) }));
    bind('#cam-dof', 'Camera Depth of Field', (event) => ({ dof: event.target.checked }));
    bind('#cam-frame-fill', 'Camera Frame Fill', (event) => {
      const value = parseFloat(event.target.value);
      const label = insp.contentBody.querySelector('#cam-frame-fill-val');
      if (label) label.textContent = `${Math.round(value * 100)}%`;
      return { frameFillRatio: value };
    });
  }
  bind('#cam-clip-near', 'Camera Clip Start', (event) => ({ near: parseFloat(event.target.value) }));
  bind('#cam-clip-far', 'Camera Clip End', (event) => ({ far: parseFloat(event.target.value) }));
}

export function renderCurveSection(insp) {
  const obj = insp.targetObject;
  const c = obj?.userData?.curveData;
  if (!c) return;
  const isText = c.kind === 'text';
  const card = insp.createCard(isText ? '3D Text Properties' : 'Curve / Spline Properties', true);
  const addPropertyRow = (label, input, valueId) => {
    const row = document.createElement('div');
    row.className = 'prop-row';

    const labelEl = document.createElement('span');
    labelEl.className = 'prop-label';
    labelEl.textContent = label;
    row.appendChild(labelEl);

    if (input.type === 'text') {
      Object.assign(input.style, {
        flex: '1',
        background: 'var(--b-bg-input)',
        color: 'var(--b-text-primary)',
        border: '1px solid var(--b-border-dark)',
        borderRadius: '3px',
        padding: '2px 5px',
        fontSize: '11px',
      });
    } else {
      input.classList.add('prop-slider');
      const value = document.createElement('span');
      value.className = 'prop-slider-val';
      value.id = valueId;
      value.textContent = input.value;
      row.appendChild(value);
    }
    row.appendChild(input);
    card.body.appendChild(row);
  };

  const addRange = (id, label, value, min, max, step) => {
    const input = document.createElement('input');
    input.type = 'range';
    input.id = id;
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value);
    addPropertyRow(label, input, `${id}-val`);
    return input;
  };

  if (isText) {
    const textInput = document.createElement('input');
    textInput.type = 'text';
    textInput.id = 'curv-text-val';
    textInput.value = String(c.text || '');
    addPropertyRow('Text', textInput);
    addRange('curv-text-depth', 'Extrude', c.depth ?? 0.16, 0.02, 1.0, 0.02);
    addRange('curv-text-size', 'Size', c.size ?? 0.8, 0.2, 2.5, 0.05);
  } else {
    addRange('curv-bevel-depth', 'Bevel Depth', c.bevelDepth ?? 0.06, 0.01, 0.4, 0.01);
    addRange('curv-resolution', 'Resolution', c.resolution ?? 16, 4, 32, 1);
    const closedRow = document.createElement('label');
    closedRow.className = 'prop-checkbox-wrap';
    closedRow.style.marginTop = '4px';
    const closedInput = document.createElement('input');
    closedInput.type = 'checkbox';
    closedInput.id = 'curv-closed';
    closedInput.checked = Boolean(c.closed);
    const closedLabel = document.createElement('span');
    closedLabel.textContent = 'Cyclic (Closed)';
    closedRow.append(closedInput, closedLabel);
    card.body.appendChild(closedRow);
  }

  const convertButton = document.createElement('button');
  convertButton.type = 'button';
  convertButton.id = 'btn-curve-to-mesh';
  convertButton.className = 'edit-action-btn';
  convertButton.style.width = '100%';
  convertButton.style.marginTop = '6px';
  convertButton.textContent = 'Convert to Editable Mesh (Alt+C)';
  card.body.appendChild(convertButton);

  if (isText) {
    card.body.querySelector('#curv-text-val')?.addEventListener('change', (e) => {
      rebuildCurveMesh(obj, { text: e.target.value });
      insp.sceneManager?.requestRender?.();
    });
    card.body.querySelector('#curv-text-depth')?.addEventListener('input', (e) => {
      const value = Number.parseFloat(e.target.value);
      if (!Number.isFinite(value)) return;
      rebuildCurveMesh(obj, { depth: value });
      const display = card.body.querySelector('#curv-text-depth-val');
      if (display) display.textContent = e.target.value;
      insp.sceneManager?.requestRender?.();
    });
    card.body.querySelector('#curv-text-size')?.addEventListener('input', (e) => {
      const value = Number.parseFloat(e.target.value);
      if (!Number.isFinite(value)) return;
      rebuildCurveMesh(obj, { size: value });
      const display = card.body.querySelector('#curv-text-size-val');
      if (display) display.textContent = e.target.value;
      insp.sceneManager?.requestRender?.();
    });
  } else {
    card.body.querySelector('#curv-bevel-depth')?.addEventListener('input', (e) => {
      const value = Number.parseFloat(e.target.value);
      if (!Number.isFinite(value)) return;
      rebuildCurveMesh(obj, { bevelDepth: value });
      const display = card.body.querySelector('#curv-bevel-depth-val');
      if (display) display.textContent = e.target.value;
      insp.sceneManager?.requestRender?.();
    });
    card.body.querySelector('#curv-resolution')?.addEventListener('input', (e) => {
      const value = Number.parseInt(e.target.value, 10);
      if (!Number.isFinite(value)) return;
      rebuildCurveMesh(obj, { resolution: value });
      const display = card.body.querySelector('#curv-resolution-val');
      if (display) display.textContent = e.target.value;
      insp.sceneManager?.requestRender?.();
    });
    card.body.querySelector('#curv-closed')?.addEventListener('change', (e) => {
      rebuildCurveMesh(obj, { closed: Boolean(e.target.checked) });
      insp.sceneManager?.requestRender?.();
    });
  }
  card.body.querySelector('#btn-curve-to-mesh')?.addEventListener('click', () => {
    convertCurveToMesh(obj, insp.sceneManager);
    insp.render();
  });
  insp.contentBody.appendChild(card.card);
}

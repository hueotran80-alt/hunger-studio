/**
 * Inspector Modifier Controls — Part A: Array, Mirror, Wireframe, Subdivide, Bevel.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
export function renderCoreModifierControlsA(mod, body, onParamChange) {
  if (mod.type === 'array') {
    const count = mod.params.count ?? 3;
    const offX = mod.params.offset?.x ?? 1.5;
    const offY = mod.params.offset?.y ?? 0.0;
    const offZ = mod.params.offset?.z ?? 0.0;
    const relOff = mod.params.useRelativeOffset !== false;
    const constOff = !!mod.params.useConstantOffset;
    const cX = mod.params.constantOffset?.x ?? 0.0;
    const cY = mod.params.constantOffset?.y ?? 0.0;
    const cZ = mod.params.constantOffset?.z ?? 0.0;

    body.innerHTML = `
      <div class="prop-row">
        <span class="prop-label">Count</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-arr-count-slider" min="1" max="20" step="1" value="${count}" />
          <span class="prop-slider-val" id="mod-arr-count-val">${count}</span>
        </div>
      </div>

      <div class="prop-row">
        <span class="prop-label">Relative</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-arr-rel" ${relOff ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Relative to Object Size</span>
        </label>
      </div>

      <div class="prop-row" id="mod-arr-rel-wrap" style="${relOff ? '' : 'display:none;'}">
        <span class="prop-label">Factor</span>
        <div class="prop-field-group">
          <div class="scrub-input-wrap">
            <span class="scrub-badge axis-x">X</span>
            <input type="number" class="scrub-input" id="mod-arr-rx" step="0.1" value="${offX}" />
          </div>
          <div class="scrub-input-wrap">
            <span class="scrub-badge axis-y">Y</span>
            <input type="number" class="scrub-input" id="mod-arr-ry" step="0.1" value="${offY}" />
          </div>
          <div class="scrub-input-wrap">
            <span class="scrub-badge axis-z">Z</span>
            <input type="number" class="scrub-input" id="mod-arr-rz" step="0.1" value="${offZ}" />
          </div>
        </div>
      </div>

      <div class="prop-row">
        <span class="prop-label">Constant</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-arr-const" ${constOff ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Absolute Distance (m)</span>
        </label>
      </div>

      <div class="prop-row" id="mod-arr-const-wrap" style="${constOff ? '' : 'display:none;'}">
        <span class="prop-label">Distance</span>
        <div class="prop-field-group">
          <div class="scrub-input-wrap">
            <span class="scrub-badge axis-x">X</span>
            <input type="number" class="scrub-input" id="mod-arr-cx" step="0.5" value="${cX}" />
          </div>
          <div class="scrub-input-wrap">
            <span class="scrub-badge axis-y">Y</span>
            <input type="number" class="scrub-input" id="mod-arr-cy" step="0.5" value="${cY}" />
          </div>
          <div class="scrub-input-wrap">
            <span class="scrub-badge axis-z">Z</span>
            <input type="number" class="scrub-input" id="mod-arr-cz" step="0.5" value="${cZ}" />
          </div>
        </div>
      </div>
    `;

    const sliderCount = body.querySelector('#mod-arr-count-slider');
    const valCount = body.querySelector('#mod-arr-count-val');
    sliderCount.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      valCount.textContent = val;
      onParamChange({ count: val });
    });

    const wrapRel = body.querySelector('#mod-arr-rel-wrap');
    body.querySelector('#mod-arr-rel').addEventListener('change', (e) => {
      wrapRel.style.display = e.target.checked ? '' : 'none';
      onParamChange({ useRelativeOffset: e.target.checked });
    });

    const inpRx = body.querySelector('#mod-arr-rx');
    const inpRy = body.querySelector('#mod-arr-ry');
    const inpRz = body.querySelector('#mod-arr-rz');
    const updateRelOffset = () => {
      onParamChange({
        offset: {
          x: parseFloat(inpRx.value) || 0,
          y: parseFloat(inpRy.value) || 0,
          z: parseFloat(inpRz.value) || 0
        }
      });
    };
    inpRx.addEventListener('input', updateRelOffset);
    inpRy.addEventListener('input', updateRelOffset);
    inpRz.addEventListener('input', updateRelOffset);

    const wrapConst = body.querySelector('#mod-arr-const-wrap');
    body.querySelector('#mod-arr-const').addEventListener('change', (e) => {
      wrapConst.style.display = e.target.checked ? '' : 'none';
      onParamChange({ useConstantOffset: e.target.checked });
    });

    const inpCx = body.querySelector('#mod-arr-cx');
    const inpCy = body.querySelector('#mod-arr-cy');
    const inpCz = body.querySelector('#mod-arr-cz');
    const updateConstOffset = () => {
      onParamChange({
        constantOffset: {
          x: parseFloat(inpCx.value) || 0,
          y: parseFloat(inpCy.value) || 0,
          z: parseFloat(inpCz.value) || 0
        }
      });
    };
    inpCx.addEventListener('input', updateConstOffset);
    inpCy.addEventListener('input', updateConstOffset);
    inpCz.addEventListener('input', updateConstOffset);
    return true;
  }

  if (mod.type === 'mirror') {
    const mX = !!mod.params.mirrorX;
    const mY = !!mod.params.mirrorY;
    const mZ = !!mod.params.mirrorZ;
    const merge = mod.params.merge !== false;
    const thresh = mod.params.mergeThreshold ?? 0.005;

    body.innerHTML = `
      <div class="prop-row">
        <span class="prop-label">Axis</span>
        <div class="mod-axis-group" style="flex: 1;">
          <button class="mod-axis-btn axis-x ${mX ? 'active' : ''}" id="mod-mir-btn-x">X</button>
          <button class="mod-axis-btn axis-y ${mY ? 'active' : ''}" id="mod-mir-btn-y">Y</button>
          <button class="mod-axis-btn axis-z ${mZ ? 'active' : ''}" id="mod-mir-btn-z">Z</button>
        </div>
      </div>

      <div class="prop-row">
        <span class="prop-label">Merge</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-mir-merge" ${merge ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Weld symmetry seam</span>
        </label>
      </div>

      <div class="prop-row">
        <span class="prop-label">Threshold</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-mir-thresh-slider" min="0.001" max="0.05" step="0.001" value="${thresh}" />
          <span class="prop-slider-val" id="mod-mir-thresh-val">${thresh.toFixed(3)}m</span>
        </div>
      </div>
    `;

    const btnX = body.querySelector('#mod-mir-btn-x');
    const btnY = body.querySelector('#mod-mir-btn-y');
    const btnZ = body.querySelector('#mod-mir-btn-z');

    btnX.addEventListener('click', () => {
      const next = !btnX.classList.contains('active');
      btnX.classList.toggle('active', next);
      onParamChange({ mirrorX: next });
    });
    btnY.addEventListener('click', () => {
      const next = !btnY.classList.contains('active');
      btnY.classList.toggle('active', next);
      onParamChange({ mirrorY: next });
    });
    btnZ.addEventListener('click', () => {
      const next = !btnZ.classList.contains('active');
      btnZ.classList.toggle('active', next);
      onParamChange({ mirrorZ: next });
    });

    body.querySelector('#mod-mir-merge').addEventListener('change', (e) => {
      onParamChange({ merge: e.target.checked });
    });

    const valThresh = body.querySelector('#mod-mir-thresh-val');
    body.querySelector('#mod-mir-thresh-slider').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      valThresh.textContent = `${val.toFixed(3)}m`;
      onParamChange({ mergeThreshold: val });
    });
    return true;
  }

  if (mod.type === 'wireframe') {
    const thickness = mod.params.thickness ?? 0.03;
    const replace = mod.params.replaceOriginal !== false;

    body.innerHTML = `
      <div class="prop-row">
        <span class="prop-label">Thickness</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-wire-thick" min="0.005" max="0.2" step="0.005" value="${thickness}" />
          <span class="prop-slider-val" id="mod-wire-thick-val">${thickness.toFixed(3)}m</span>
        </div>
      </div>

      <div class="prop-row">
        <span class="prop-label">Replace</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-wire-replace" ${replace ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Remove original faces</span>
        </label>
      </div>
    `;

    const valThick = body.querySelector('#mod-wire-thick-val');
    body.querySelector('#mod-wire-thick').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      valThick.textContent = `${val.toFixed(3)}m`;
      onParamChange({ thickness: val });
    });
    body.querySelector('#mod-wire-replace').addEventListener('change', (e) => {
      onParamChange({ replaceOriginal: e.target.checked });
    });
    return true;
  }

  if (mod.type === 'subdivide' || mod.type === 'subdivision') {
    const subdivisions = mod.params.subdivisions ?? 1;
    const renderLevels = mod.params.renderLevels ?? Math.max(subdivisions, 2);
    const subType = mod.params.subdivisionType || (mod.params.smooth === false ? 'simple' : 'catmull-clark');
    const crease = mod.params.crease ?? 0.0;
    const uvSmooth = mod.params.uvSmooth !== false;

    body.innerHTML = `
      <div class="prop-row">
        <span class="prop-label">Type</span>
        <div class="mod-axis-group" style="flex: 1;">
          <button class="mod-axis-btn ${subType === 'catmull-clark' ? 'active' : ''}" id="mod-sub-type-cc" style="flex:1;">Catmull-Clark</button>
          <button class="mod-axis-btn ${subType === 'simple' ? 'active' : ''}" id="mod-sub-type-simple" style="flex:1;">Simple</button>
        </div>
      </div>

      <div class="prop-row">
        <span class="prop-label">Levels Viewport</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-sub-level" min="0" max="4" step="1" value="${subdivisions}" />
          <span class="prop-slider-val" id="mod-sub-level-val">${subdivisions}</span>
        </div>
      </div>

      <div class="prop-row">
        <span class="prop-label">Render</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-sub-render" min="1" max="4" step="1" value="${renderLevels}" />
          <span class="prop-slider-val" id="mod-sub-render-val">${renderLevels}</span>
        </div>
      </div>

      <div class="prop-row">
        <span class="prop-label">Crease</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-sub-crease" min="0" max="1" step="0.05" value="${crease}" />
          <span class="prop-slider-val" id="mod-sub-crease-val">${crease.toFixed(2)}</span>
        </div>
      </div>

      <div class="prop-row">
        <span class="prop-label">UV Smooth</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-sub-uv" ${uvSmooth ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Interpolate texture coordinates</span>
        </label>
      </div>
    `;

    body.querySelector('#mod-sub-type-cc').addEventListener('click', () => {
      onParamChange({ subdivisionType: 'catmull-clark', smooth: true });
    });
    body.querySelector('#mod-sub-type-simple').addEventListener('click', () => {
      onParamChange({ subdivisionType: 'simple', smooth: false });
    });

    const valSub = body.querySelector('#mod-sub-level-val');
    body.querySelector('#mod-sub-level').addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      valSub.textContent = val;
      onParamChange({ subdivisions: val, levels: val });
    });

    const valRender = body.querySelector('#mod-sub-render-val');
    body.querySelector('#mod-sub-render').addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      valRender.textContent = val;
      onParamChange({ renderLevels: val });
    });

    const valCrease = body.querySelector('#mod-sub-crease-val');
    body.querySelector('#mod-sub-crease').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      valCrease.textContent = val.toFixed(2);
      onParamChange({ crease: val });
    });

    body.querySelector('#mod-sub-uv').addEventListener('change', (e) => {
      onParamChange({ uvSmooth: e.target.checked });
    });
    return true;
  }

  if (mod.type === 'bevel') {
    const cad = mod.params.cadSolid === true;
    const width = Number(mod.params.width ?? 0.08);
    const segments = Number(mod.params.segments ?? 1);
    const unit = cad ? 1000 : 1;
    const displayWidth = value => Number((value * unit).toFixed(cad ? 3 : 6));
    const profile = mod.params.profile ?? 0.5;
    const clampOverlap = mod.params.clampOverlap !== false;
    const limitMethod = mod.params.limitMethod || 'none';
    const angleLimitDeg = mod.params.angleLimitDeg ?? 30;
    const hardenNormals = !!mod.params.hardenNormals;

    body.innerHTML = `
      <div class="prop-row">
        <label class="prop-label" for="mod-bev-width-val">${cad ? (segments === 1 ? 'Width (mm)' : 'Radius (mm)') : 'Width (m)'}</label>
        <div class="prop-slider-wrap prop-field-group">
          <input type="range" class="prop-slider" id="mod-bev-width" aria-label="Bevel width in metres" min="0.000001" max="${cad ? Math.max(.01,width) : .5}" step="0.000001" value="${width}" />
          <div class="scrub-input-wrap" style="flex:0 0 74px">
            <input type="number" class="scrub-input" id="mod-bev-width-val" min="${unit * .000001}" max="${unit * .5}" step="any" value="${displayWidth(width)}" />
          </div>
        </div>
      </div>

      <div class="prop-row">
        <label class="prop-label" for="mod-bev-seg">${cad ? 'Resolution' : 'Segments'}</label>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-bev-seg" min="1" max="8" step="1" value="${segments}" />
          <span class="prop-slider-val" id="mod-bev-seg-val">${segments}</span>
        </div>
      </div>
      ${cad ? '<div class="prop-hint">CAD · Local dimensions<br>1 chamfer · 2–8 round fillet</div>' : `
      <div class="prop-row">
        <span class="prop-label">Profile</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-bev-prof" min="0" max="1" step="0.05" value="${profile}" />
          <span class="prop-slider-val" id="mod-bev-prof-val">${profile.toFixed(2)}</span>
        </div>
      </div>

      <div class="prop-row">
        <span class="prop-label">Limit Method</span>
        <select class="prop-select" id="mod-bev-limit" style="flex:1;">
          <option value="none" ${limitMethod === 'none' ? 'selected' : ''}>None (All Edges)</option>
          <option value="angle" ${limitMethod === 'angle' ? 'selected' : ''}>Angle</option>
          <option value="weight" ${limitMethod === 'weight' ? 'selected' : ''}>Weight</option>
        </select>
      </div>

      <div class="prop-row" id="row-bev-angle" style="${limitMethod === 'angle' ? '' : 'display:none;'}">
        <span class="prop-label">Angle Limit</span>
        <div class="prop-slider-wrap">
          <input type="range" class="prop-slider" id="mod-bev-angle" min="1" max="180" step="1" value="${angleLimitDeg}" />
          <span class="prop-slider-val" id="mod-bev-angle-val">${angleLimitDeg}°</span>
        </div>
      </div>

      <div class="prop-row">
        <span class="prop-label">Clamp Overlap</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-bev-clamp" ${clampOverlap ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Prevent intersecting bevels</span>
        </label>
      </div>

      <div class="prop-row">
        <span class="prop-label">Harden Normals</span>
        <label class="prop-checkbox-wrap">
          <input type="checkbox" class="prop-checkbox" id="mod-bev-harden" ${hardenNormals ? 'checked' : ''} />
          <span style="font-size: 11px; color: var(--b-text-secondary);">Match adjacent flat face normals</span>
        </label>
      </div>`}
    `;

    const slider = body.querySelector('#mod-bev-width');
    const field = body.querySelector('#mod-bev-width-val');
    const resolution = body.querySelector('#mod-bev-seg');
    slider.oninput = () => { field.value = displayWidth(slider.valueAsNumber); };
    resolution.oninput = () => { body.querySelector('#mod-bev-seg-val').textContent = resolution.value; };
    field.onchange = () => {
      if (!field.value || !field.reportValidity()) { field.value = displayWidth(slider.valueAsNumber); return; }
      const value = field.valueAsNumber / unit;
      if (value > Number(slider.max)) slider.max = value;
      slider.value = value;
      onParamChange({ width:value });
    };
    // Rebuild the exact solid on release, not once per pointer pixel.
    slider.addEventListener(cad ? 'change' : 'input', () => onParamChange({ width:slider.valueAsNumber }));
    resolution.addEventListener(cad ? 'change' : 'input', () => onParamChange({ segments:resolution.valueAsNumber }));
    if (cad) return true;
    body.querySelector('#mod-bev-prof').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      body.querySelector('#mod-bev-prof-val').textContent = val.toFixed(2);
      onParamChange({ profile: val });
    });
    const rowAngle = body.querySelector('#row-bev-angle');
    body.querySelector('#mod-bev-limit').addEventListener('change', (e) => {
      rowAngle.style.display = e.target.value === 'angle' ? '' : 'none';
      onParamChange({ limitMethod: e.target.value });
    });
    body.querySelector('#mod-bev-angle').addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      body.querySelector('#mod-bev-angle-val').textContent = `${val}°`;
      onParamChange({ angleLimitDeg: val });
    });
    body.querySelector('#mod-bev-clamp').addEventListener('change', (e) => {
      onParamChange({ clampOverlap: e.target.checked });
    });
    body.querySelector('#mod-bev-harden').addEventListener('change', (e) => {
      onParamChange({ hardenNormals: e.target.checked });
    });
    return true;
  }

  return false;
}

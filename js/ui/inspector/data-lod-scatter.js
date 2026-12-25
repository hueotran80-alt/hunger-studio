/**
 * Inspector Performance, Auto-LOD & GPU Scatter Section (lazy-loaded with Data tab).
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
const formatCount = (n) => (Math.abs(Number(n) || 0) < 1000 ? String(n) : Number(n).toLocaleString());

export function renderPerformanceLodScatterSection(insp) {
  const obj = insp.targetObject;
  if (!obj) return;
  const lodMgr = typeof window !== 'undefined' ? (window.lodManager || window.engine?.lodManager) : null;
  const instSys = typeof window !== 'undefined' ? (window.instancingSystem || window.engine?.instancingSystem) : null;
  const isScatter = Boolean(obj.userData?.isScatterGroup);

  const card = insp.createCard(
    isScatter ? '🌿 GPU Scatter Group & Foliage Brush' : '⚡ Performance, Auto-LOD & GPU Scatter',
    isScatter
  );
  card.card.dataset.complexity = 'pro';
  card.card.classList.add('prop-card-advanced');

  if (isScatter) {
    const spec = obj.userData.scatterSpec || {};
    const total = Number(obj.userData.instanceCount ?? 0);
    const [c0, c1, c2] = obj.userData._activeTierCounts || [total, 0, 0];
    const d1 = spec.lodDistances?.[1] ?? 18;
    const d2 = spec.lodDistances?.[2] ?? 42;
    const maxD = spec.maxDistance ?? 140;
    const brushActive = Boolean(instSys?.brushState?.active && instSys?.brushState?.group === obj);
    const brushMode = instSys?.brushState?.mode || 'paint';
    const brushRadius = instSys?.brushState?.radius ?? 1.4;

    card.body.innerHTML = `
      <div style="font-size:11px; color:var(--b-text-secondary); margin-bottom:8px; display:flex; justify-content:space-between;">
        <span>Total GPU Instances: <strong style="color:var(--status-ok, #55efc4);">${formatCount(total)}</strong></span>
        <span>LOD0: ${c0} · LOD1: ${c1} · LOD2: ${c2}</span>
      </div>
      <div class="prop-row" style="margin-bottom:6px;">
        <span class="prop-label">Wind Sway (GPU)</span>
        <input type="checkbox" id="insp-scatter-wind" ${spec.windSway ? 'checked' : ''} style="cursor:pointer;" />
      </div>
      <div class="prop-row" style="margin-bottom:6px;">
        <span class="prop-label">LOD1 / LOD2 (m)</span>
        <div style="display:flex; gap:4px; flex:1;">
          <input type="number" id="insp-scatter-d1" value="${d1}" min="1" max="500" step="1" style="width:50%; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); border-radius:3px; padding:2px 4px; font-size:11px;" />
          <input type="number" id="insp-scatter-d2" value="${d2}" min="2" max="800" step="1" style="width:50%; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); border-radius:3px; padding:2px 4px; font-size:11px;" />
        </div>
      </div>
      <div class="prop-row" style="margin-bottom:8px;">
        <span class="prop-label">Max Cull Dist</span>
        <input type="number" id="insp-scatter-maxd" value="${maxD}" min="10" max="2000" step="5" style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); border-radius:3px; padding:2px 6px; font-size:11px;" />
      </div>
      <div style="padding:7px; background:rgba(85,239,196,0.06); border:1px solid rgba(85,239,196,0.24); border-radius:4px; margin-bottom:6px;">
        <div style="font-size:10px; font-weight:600; color:var(--status-ok, #55efc4); margin-bottom:5px;">🖌️ FOLIAGE PAINT / ERASE BRUSH (Shift = Erase)</div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:5px; margin-bottom:6px;">
          <button class="blender-btn" id="btn-insp-foliage-paint" style="padding:4px 6px; font-size:11px; background:${brushActive && brushMode === 'paint' ? '#00b894' : 'var(--b-bg-input)'}; color:${brushActive && brushMode === 'paint' ? '#081512' : 'var(--b-text-primary)'}; border:1px solid var(--b-border-dark); border-radius:3px; cursor:pointer; font-weight:600;">
            ${brushActive && brushMode === 'paint' ? '⏹ Stop Paint' : '🖌️ Paint Brush'}
          </button>
          <button class="blender-btn" id="btn-insp-foliage-erase" style="padding:4px 6px; font-size:11px; background:${brushActive && brushMode === 'erase' ? '#e17055' : 'var(--b-bg-input)'}; color:${brushActive && brushMode === 'erase' ? '#fff' : 'var(--b-text-primary)'}; border:1px solid var(--b-border-dark); border-radius:3px; cursor:pointer; font-weight:600;">
            ${brushActive && brushMode === 'erase' ? '⏹ Stop Erase' : '🧹 Erase Brush'}
          </button>
        </div>
        <div class="prop-row">
          <span class="prop-label">Brush Radius</span>
          <div style="flex:1; display:flex; align-items:center; gap:6px;">
            <input type="range" id="insp-foliage-radius" min="0.2" max="6.0" step="0.1" value="${brushRadius}" style="flex:1;" />
            <span id="insp-foliage-radius-val" style="width:32px; text-align:right; font-size:10px;">${Number(brushRadius).toFixed(1)}m</span>
          </div>
        </div>
      </div>
    `;

    card.body.querySelector('#insp-scatter-wind')?.addEventListener('change', (e) => {
      instSys?.setGroupWindSway?.(obj, e.target.checked);
    });
    const syncDists = () => {
      const nd1 = Math.max(1, parseFloat(card.body.querySelector('#insp-scatter-d1')?.value) || 18);
      const nd2 = Math.max(nd1 + 1, parseFloat(card.body.querySelector('#insp-scatter-d2')?.value) || 42);
      const nmax = Math.max(nd2 + 2, parseFloat(card.body.querySelector('#insp-scatter-maxd')?.value) || 140);
      obj.userData.scatterSpec.lodDistances = [0, nd1, nd2];
      obj.userData.scatterSpec.maxDistance = nmax;
      obj.userData._lastCullKey = '';
      if (window.engine?.camera) instSys?.updateGroup?.(obj, window.engine.camera, 1.0, true);
      window.engine?.requestRender?.();
    };
    card.body.querySelector('#insp-scatter-d1')?.addEventListener('change', syncDists);
    card.body.querySelector('#insp-scatter-d2')?.addEventListener('change', syncDists);
    card.body.querySelector('#insp-scatter-maxd')?.addEventListener('change', syncDists);

    card.body.querySelector('#btn-insp-foliage-paint')?.addEventListener('click', () => {
      if (!instSys) return;
      if (instSys.brushState.active && instSys.brushState.group === obj && instSys.brushState.mode === 'paint') {
        instSys.stopFoliageBrush();
      } else {
        instSys.startFoliageBrush(obj, null, { mode: 'paint' });
      }
      insp.render();
    });
    card.body.querySelector('#btn-insp-foliage-erase')?.addEventListener('click', () => {
      if (!instSys) return;
      if (instSys.brushState.active && instSys.brushState.group === obj && instSys.brushState.mode === 'erase') {
        instSys.stopFoliageBrush();
      } else {
        instSys.startFoliageBrush(obj, null, { mode: 'erase' });
      }
      insp.render();
    });
    card.body.querySelector('#insp-foliage-radius')?.addEventListener('input', (e) => {
      const r = parseFloat(e.target.value) || 1.4;
      if (instSys) instSys.brushState.radius = r;
      const lbl = card.body.querySelector('#insp-foliage-radius-val');
      if (lbl) lbl.textContent = `${r.toFixed(1)}m`;
    });

    insp.contentBody.appendChild(card.card);
    return;
  }

  const curFactor = Number(obj.userData?.meshDetailFactor ?? 1.0);
  const curPct = Math.round(Math.min(1.0, curFactor) * 100);
  const autoCfg = obj.userData?.autoLOD;
  const autoOn = Boolean(autoCfg?.enabled);
  let curTris = 0;
  obj.traverse((n) => {
    if (n.isMesh && n.geometry?.attributes?.position) {
      const g = n.geometry;
      curTris += g.index ? Math.floor(g.index.count / 3) : Math.floor(g.attributes.position.count / 3);
    }
  });

  const hasEditableDetailMeshes = Boolean(obj.isMesh || insp._collectEditableMeshes(obj).length > 0);
  card.body.innerHTML = `
    ${hasEditableDetailMeshes ? `
    <div class="prop-row" style="margin-bottom:6px;">
      <span class="prop-label" title="Non-destructive Rust WASM QEM mesh simplification (preserves 100% base geometry)">Detail (%)</span>
      <div style="flex:1; display:flex; align-items:center; gap:6px;">
        <input type="range" id="insp-mesh-detail-slider" min="5" max="100" step="5" value="${curPct}" style="flex:1;" />
        <span id="insp-mesh-detail-val" style="width:38px; text-align:right; font-family:monospace; font-size:10px;">${curPct}%</span>
      </div>
    </div>
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; font-size:10px; color:var(--b-text-secondary);">
      <span id="insp-mesh-detail-tris">Active Tris: ${formatCount(curTris)}</span>
      <div style="display:flex; gap:4px;">
        <button class="blender-btn" id="btn-insp-detail-reset" style="padding:2px 6px; font-size:10px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">100%</button>
        <button class="blender-btn" id="btn-insp-detail-sub1" title="Subdivide +1 (preserves UVs)" style="padding:2px 6px; font-size:10px; background:var(--b-bg-input); border:1px solid var(--b-border-dark); color:var(--b-text-primary); border-radius:3px; cursor:pointer;">+Subdiv</button>
      </div>
    </div>
    ` : ''}

    <div style="padding:7px; background:rgba(0,184,148,0.06); border:1px solid rgba(0,184,148,0.25); border-radius:4px; margin-bottom:8px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
        <span style="font-size:11px; font-weight:600; color:var(--status-ok, #55efc4);">⚡ Auto-LOD (3 Tiers · Rust QEM)</span>
        <input type="checkbox" id="insp-autolod-toggle" ${autoOn ? 'checked' : ''} style="cursor:pointer;" />
      </div>
      <div style="font-size:10px; color:var(--b-text-secondary);">
        ${autoOn
          ? `LOD0: ${formatCount(autoCfg.lod0Tris)} → LOD1: ${formatCount(autoCfg.lod1Tris)} → LOD2: ${formatCount(autoCfg.lod2Tris)} tris`
          : 'Automatically lowers distant & Fast-Orbit polygon count'}
      </div>
    </div>

    <div style="padding:7px; background:var(--surface-2, rgba(255,255,255,0.03)); border:1px solid var(--b-border-dark); border-radius:4px;">
      <div style="font-size:10px; font-weight:600; color:var(--b-text-secondary); margin-bottom:6px;">🌿 SCATTER / BATCH GPU INSTANCES:</div>
      <div class="prop-row" style="margin-bottom:5px;">
        <span class="prop-label">Preset</span>
        <select id="insp-scatter-preset" style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); border-radius:3px; padding:2px 4px; font-size:11px;">
          <option value="grass">🌿 Grass Tuft (15 tris · Wind)</option>
          <option value="tree">🌲 Stylized Tree (3-LOD · Wind)</option>
          <option value="rock">🪨 Low-Poly Boulder</option>
          <option value="self">📦 Scatter Selected Object</option>
        </select>
      </div>
      <div class="prop-row" style="margin-bottom:6px;">
        <span class="prop-label">Count</span>
        <input type="number" id="insp-scatter-count" value="5000" min="10" max="80000" step="100" style="flex:1; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); border-radius:3px; padding:2px 6px; font-size:11px;" />
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:5px;">
        <button class="blender-btn" id="btn-insp-run-scatter" style="padding:4px 6px; font-size:10px; background:#00b894; color:#081512; border:none; border-radius:3px; cursor:pointer; font-weight:600;">
          🌿 Scatter on Surface
        </button>
        <button class="blender-btn" id="btn-insp-batch-instances" title="Convert selected meshes into 1 GPU InstancedGroup (Alt+Shift+D)" style="padding:4px 6px; font-size:10px; background:var(--b-bg-input); color:var(--b-text-primary); border:1px solid var(--b-border-dark); border-radius:3px; cursor:pointer;">
          ⚡ Batch Selected
        </button>
      </div>
    </div>
  `;

  card.body.querySelector('#insp-mesh-detail-slider')?.addEventListener('change', async (e) => {
    const pct = Math.max(5, Math.min(100, parseInt(e.target.value, 10) || 100));
    const lbl = card.body.querySelector('#insp-mesh-detail-val');
    if (lbl) lbl.textContent = `${pct}%`;
    if (lodMgr && hasEditableDetailMeshes) {
      const res = await lodMgr.setMeshDetailLevel(obj, pct / 100);
      const triEl = card.body.querySelector('#insp-mesh-detail-tris');
      if (res && triEl) triEl.textContent = `Active Tris: ${formatCount(res.currentTriangles)} / ${formatCount(res.baseTriangles)}`;
    }
  });
  card.body.querySelector('#insp-mesh-detail-slider')?.addEventListener('input', (e) => {
    const lbl = card.body.querySelector('#insp-mesh-detail-val');
    if (lbl) lbl.textContent = `${e.target.value}%`;
  });
  card.body.querySelector('#btn-insp-detail-reset')?.addEventListener('click', async () => {
    if (lodMgr && hasEditableDetailMeshes) {
      await lodMgr.setMeshDetailLevel(obj, 1.0);
      insp.render();
    }
  });
  card.body.querySelector('#btn-insp-detail-sub1')?.addEventListener('click', async () => {
    if (lodMgr && hasEditableDetailMeshes) {
      await lodMgr.setMeshDetailLevel(obj, 2.0);
      insp.render();
    }
  });

  card.body.querySelector('#insp-autolod-toggle')?.addEventListener('change', async (e) => {
    if (!lodMgr) return;
    if (e.target.checked) {
      await lodMgr.enableAutoLOD(obj);
    } else {
      lodMgr.disableAutoLOD(obj);
    }
    insp.render();
  });

  card.body.querySelector('#btn-insp-run-scatter')?.addEventListener('click', async () => {
    if (!instSys) return;
    const presetVal = card.body.querySelector('#insp-scatter-preset')?.value || 'grass';
    const countVal = Math.max(1, parseInt(card.body.querySelector('#insp-scatter-count')?.value, 10) || 2000);
    const source = presetVal === 'self' ? obj : presetVal;
    const surface = (presetVal !== 'self' && obj.isMesh) ? obj : null;
    const grp = await instSys.scatterOnSurface(source, surface, {
      count: countVal,
      sceneManager: insp.sceneManager,
    });
    if (grp) {
      window.outliner?.render?.();
      insp.setTargetObject(grp);
    }
  });

  card.body.querySelector('#btn-insp-batch-instances')?.addEventListener('click', async () => {
    if (!instSys) return;
    const selected = insp.sceneManager?.getSelectedObjects?.() || [obj];
    const grp = await instSys.batchMeshesToInstanceGroup(selected, { sceneManager: insp.sceneManager });
    if (grp) {
      window.outliner?.render?.();
      insp.setTargetObject(grp);
    }
  });

  insp.contentBody.appendChild(card.card);
}

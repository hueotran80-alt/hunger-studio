/**
 * Inspector Paint Layers, Rust BVH Texture Baker & Shader Nodes Section (lazy with Material tab).
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { escapeHtml } from '../../core/escape-html.js';
import { bakeMeshTexture } from '../../render/texture-baker.js';
import { getPaintLayerStack } from '../../core/paint-layers.js';
import { ShaderGraph, getShaderGraphForMaterial } from '../../core/shader-graph.js';
import { applyShaderGraphToMaterial } from '../../core/shader-compiler-three.js';

export function renderSurfacePaintAndBakeSection(insp) {
  const mesh = insp.targetObject;
  if (!mesh?.isMesh) return;
  const card = insp.createCard('Paint, Bake & Shader Nodes', false);
  card.card.dataset.complexity = 'pro';
  card.card.classList.add('prop-card-advanced');
  const matArray = Array.isArray(mesh.material) ? mesh.material : null;
  let matSlotIdx = 0;
  if (matArray && matArray.length > 0) {
    const rawIdx = insp._activeMatSlotIndex?.get(mesh) ?? mesh.userData?._activeMatSlotIndex ?? 0;
    matSlotIdx = Math.max(0, Math.min(matArray.length - 1, Number(rawIdx) || 0));
  }
  const mat = matArray ? matArray[matSlotIdx] : mesh.material;
  const stack = mat ? getPaintLayerStack(mat) : null;
  const hasSg = mat ? Boolean(getShaderGraphForMaterial(mat)) : false;

  const otherMeshes = [];
  insp.sceneManager?.scene?.traverseVisible?.((n) => {
    if (n.isMesh && n !== mesh && !n.userData?.isSystemHelper && !n.userData?.isHelper && !n.userData?.isLightHelper) {
      otherMeshes.push(n);
    }
  });
  const highOpts = otherMeshes.map((m) => `<option value="${escapeHtml(m.uuid)}">${escapeHtml(m.name || m.uuid.slice(0, 6))}</option>`).join('');

  card.body.innerHTML = `
    <div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:8px;">
      <button type="button" id="btn-insp-enter-tp" class="prop-mini-btn" style="flex:1;padding:4px 6px;font-size:10px;background:var(--b-bg-input);color:var(--b-text-primary);border:1px solid var(--b-border-dark);border-radius:3px;cursor:pointer;">🖌️ Texture Paint</button>
      <button type="button" id="btn-insp-enter-vp" class="prop-mini-btn" style="flex:1;padding:4px 6px;font-size:10px;background:var(--b-bg-input);color:var(--b-text-primary);border:1px solid var(--b-border-dark);border-radius:3px;cursor:pointer;">🎨 Vertex Paint</button>
      <button type="button" id="btn-insp-open-sg" class="prop-mini-btn" style="flex:1;padding:4px 6px;font-size:10px;background:var(--b-bg-input);color:var(--b-text-primary);border:1px solid var(--b-border-dark);border-radius:3px;cursor:pointer;">🧩 ${hasSg ? 'Edit Nodes' : 'Init Nodes'}</button>
    </div>
    <div style="padding-top:6px;border-top:1px solid var(--b-border-dark);">
      <div style="font-size:11px;font-weight:600;color:var(--status-warn, #fbbf24);margin-bottom:6px;">Rust BVH Texture Baker${matArray && matArray.length > 1 ? ` (Slot #${matSlotIdx + 1})` : ''}</div>
      <div class="prop-row">
        <label class="prop-label" for="bake-mode-select">Map Type</label>
        <select id="bake-mode-select" aria-label="Bake Map Type" style="flex:1;background:var(--b-bg-input);color:var(--b-text-primary);border:1px solid var(--b-border-dark);border-radius:3px;padding:2px 4px;font-size:11px;">
          <option value="ao">Ambient Occlusion (AO)</option>
          <option value="normal">Tangent Normal Map</option>
          <option value="worldNormal">World Normal Map</option>
          <option value="curvature">Curvature / Edge Wear</option>
          <option value="position">Position Map</option>
          <option value="combined">Combined Lightmap (GI)</option>
        </select>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="bake-res-select">Resolution</label>
        <select id="bake-res-select" aria-label="Bake Resolution" style="flex:1;background:var(--b-bg-input);color:var(--b-text-primary);border:1px solid var(--b-border-dark);border-radius:3px;padding:2px 4px;font-size:11px;">
          <option value="256">256 × 256</option>
          <option value="512" selected>512 × 512</option>
          <option value="1024">1024 × 1024</option>
        </select>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="bake-highpoly-select">High-Poly</label>
        <select id="bake-highpoly-select" aria-label="High-Poly Source Mesh" style="flex:1;background:var(--b-bg-input);color:var(--b-text-primary);border:1px solid var(--b-border-dark);border-radius:3px;padding:2px 4px;font-size:11px;">
          <option value="">Self-Bake (Current Mesh)</option>
          ${highOpts}
        </select>
      </div>
      <div class="prop-row">
        <label class="prop-label" for="bake-samples-input">Samples</label>
        <input type="number" id="bake-samples-input" aria-label="Bake Samples" min="1" max="128" value="16" style="width:65px;background:var(--b-bg-input);color:var(--b-text-primary);border:1px solid var(--b-border-dark);border-radius:3px;padding:2px 4px;font-size:11px;">
        <label class="prop-label" for="bake-margin-input" style="min-width:46px;margin-left:6px;">Margin</label>
        <input type="number" id="bake-margin-input" aria-label="Bake Padding Margin" min="0" max="16" value="4" style="width:48px;background:var(--b-bg-input);color:var(--b-text-primary);border:1px solid var(--b-border-dark);border-radius:3px;padding:2px 4px;font-size:11px;">
      </div>
      <div style="display:flex;align-items:center;gap:6px;margin-top:6px;">
        <button type="button" id="btn-run-rust-bake" style="flex:1;padding:5px 8px;font-size:11px;font-weight:600;background:#b45309;color:#fff;border:1px solid #d97706;border-radius:4px;cursor:pointer;">🔥 Bake Texture</button>
        <span id="bake-status-text" style="font-size:10px;color:var(--b-text-secondary);">${stack ? `${stack.slots.size} paint slot(s)` : 'Ready'}</span>
      </div>
    </div>
  `;

  card.body.querySelector('#btn-insp-enter-tp')?.addEventListener('click', () => {
    window.paintMode?.enter(mesh, 'texture-paint');
  });
  card.body.querySelector('#btn-insp-enter-vp')?.addEventListener('click', () => {
    window.paintMode?.enter(mesh, 'vertex-paint');
  });
  card.body.querySelector('#btn-insp-open-sg')?.addEventListener('click', () => {
    if (mesh.userData) mesh.userData._activeMatSlotIndex = matSlotIdx;
    if (mat && !getShaderGraphForMaterial(mat)) {
      const g = ShaderGraph.createDefault();
      applyShaderGraphToMaterial(mat, g);
    }
    document.querySelector('.dock-tab[data-pane="dock-shader-editor"]')?.click();
    window.shaderEditor?.syncFromSelection();
  });
  card.body.querySelector('#btn-run-rust-bake')?.addEventListener('click', async () => {
    const btn = card.body.querySelector('#btn-run-rust-bake');
    const status = card.body.querySelector('#bake-status-text');
    const mode = card.body.querySelector('#bake-mode-select')?.value || 'ao';
    const size = parseInt(card.body.querySelector('#bake-res-select')?.value || '512', 10);
    const samples = parseInt(card.body.querySelector('#bake-samples-input')?.value || '16', 10);
    const margin = parseInt(card.body.querySelector('#bake-margin-input')?.value || '4', 10);
    const hpUuid = card.body.querySelector('#bake-highpoly-select')?.value || '';
    const highPolyMesh = hpUuid ? otherMeshes.find((m) => m.uuid === hpUuid) : null;
    if (btn) btn.disabled = true;
    if (status) status.textContent = 'Baking…';
    try {
      const res = await bakeMeshTexture({
        mesh,
        scene: insp.sceneManager?.scene,
        highPolyMesh,
        mode,
        width: size,
        height: size,
        samples,
        margin,
        applyToMaterial: true,
        slotIndex: matSlotIdx,
      });
      if (status) status.textContent = `✓ ${res.mode} (${res.ms}ms)`;
      insp.sceneManager?.requestRender?.();
    } catch (err) {
      if (status) status.textContent = `ERR: ${err.message}`;
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  insp.contentBody.appendChild(card.card);
}

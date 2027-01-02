import './panel-strings.js';
import { applyTranslations, getLang, t } from '../core/i18n.js';
import { shareImageSize } from './share-options.js';
import { showPanel, hidePanel } from './panel-host.js';
/**
 * Web Blender Studio - Export Options Dialog (glTF / GLB Commercial Optimizer UI)
 * Opens from File -> Export -> glTF / GLB Options...
 * Uses shared `inspectSceneBudget()` and `StudioExporter.exportGLTF()` options.
 * File: js/ui/export-dialog.js
 */
import { inspectSceneBudget } from '../core/scene-budget.js';

const EXPORT_PRESETS = {
  web_share: {
    label: 'Web Share (Balanced)',
    textureFormat: 'source',
    compression: 'auto',
    lossyDataMaps: false,
    maxTextureSize: 0,
    indexGeometries: false,
    deduplicateMaterials: false,
    tier: 'architecture',
  },
  mobile_fast: {
    label: 'Mobile / Fast Embed',
    textureFormat: 'auto',
    compression: 'quantize_webp',
    lossyDataMaps: false,
    maxTextureSize: 512,
    indexGeometries: true,
    deduplicateMaterials: true,
    tier: 'product',
  },
  dcc_lossless: {
    label: 'DCC / Original size',
    textureFormat: 'source',
    compression: 'none',
    lossyDataMaps: false,
    maxTextureSize: 0,
    indexGeometries: false,
    deduplicateMaterials: false,
    tier: 'architecture',
  },
};

function formatExportBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function setExportLabel(button, busy) {
  button.dataset.i18n = busy ? 'panel.exporting' : 'panel.exportModel';
  button.textContent = t(button.dataset.i18n);
}

export class ExportOptionsDialog {
  constructor(app) {
    this.app = app;
    this.overlay = null;
    this._busy = false;
  }

  open() {
    if (this.overlay) {
      this._refreshBudget();
      this.overlay.hidden = false;
      this.overlay.style.display = 'flex';
    } else {
      this._buildDom();
      this._refreshBudget();
    }
    const runBtn = this.overlay?.querySelector('#exp-dlg-run');
    const estBtn = this.overlay?.querySelector('#exp-dlg-estimate');
    const statusHint = this.overlay?.querySelector('#exp-dlg-status');
    if (runBtn) {
      if (this.app?.exporter?._exportInProgress) {
        setExportLabel(runBtn, true);
        runBtn.disabled = true;
        if (estBtn) estBtn.disabled = true;
        if (statusHint) statusHint.textContent = 'Previous export is finishing cleanup — button will re-enable automatically.';
      } else {
        setExportLabel(runBtn, false);
        runBtn.disabled = false;
        if (estBtn) estBtn.disabled = false;
        if (statusHint) statusHint.textContent = '';
      }
    }
    if (!this._boundSettled) {
      this._boundSettled = () => {
        const btn = this.overlay?.querySelector('#exp-dlg-run');
        const eBtn = this.overlay?.querySelector('#exp-dlg-estimate');
        const hint = this.overlay?.querySelector('#exp-dlg-status');
        if (btn && !this._busy && !this.app?.exporter?._exportInProgress) {
          setExportLabel(btn, false);
          btn.disabled = false;
          if (eBtn) eBtn.disabled = false;
          if (hint) hint.textContent = '';
        }
      };
      window.addEventListener('studio:exportSettled', this._boundSettled);
    }
    applyTranslations(this.overlay);
    showPanel(this.overlay, () => this.close(), 'export');
    const focusFirst = this.overlay?.querySelector('#exp-dlg-preset, button, select, input');
    focusFirst?.focus?.();
  }

  close() {
    if (this._busy || this._exportAbort) {
      this._exportCancelGen = (this._exportCancelGen || 0) + 1;
      try { this._exportAbort?.abort?.(); } catch (_) {}
      this._exportAbort = null;
      this._busy = false;
      const runBtn = this.overlay?.querySelector('#exp-dlg-run');
      const estBtn = this.overlay?.querySelector('#exp-dlg-estimate');
      if (runBtn && !this.app?.exporter?._exportInProgress) {
        setExportLabel(runBtn, false);
        runBtn.disabled = false;
        if (estBtn) estBtn.disabled = false;
      }
    }
    hidePanel(this.overlay);
    if (this.overlay) this.overlay.style.display = 'none';
  }

  _buildDom() {
    const overlay = document.createElement('div');
    overlay.id = 'hunger-export-options-overlay';
    overlay.className = 'wbs-modal-backdrop';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Export glTF / GLB Options');
    overlay.style.cssText = 'position:fixed;inset:0;background:var(--backdrop-scrim, rgba(10,12,16,0.68));z-index:var(--z-modal, 10050);display:flex;align-items:center;justify-content:center;font-family:Inter,system-ui,sans-serif;';
    overlay.innerHTML = `
      <div style="width:460px;max-width:94vw;background:var(--surface-1);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:8px;box-shadow:var(--shadow-modal, 0 20px 50px rgba(0,0,0,0.55));overflow:hidden;">
        <div style="display:flex;align-items:center;justify-content:space-between;padding:12px 16px;background:var(--surface-0);border-bottom:1px solid var(--border-base);">
          <strong style="font-size:13px;letter-spacing:0.2px;" data-i18n="panel.export">Export glTF / GLB Options</strong>
          <button id="exp-dlg-close" style="background:none;border:none;color:var(--text-secondary);cursor:pointer;font-size:16px;">&times;</button>
        </div>
        <div style="padding:14px 16px;display:flex;flex-direction:column;gap:11px;font-size:12px;">
          <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span data-i18n="panel.preset">Preset</span>
            <select id="exp-dlg-preset" style="width:230px;background:var(--surface-input);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:4px;padding:5px 8px;">
              <option value="web_share">Web Share (original size, Auto)</option>
              <option value="mobile_fast">Mobile / Fast Embed (512px)</option>
              <option value="dcc_lossless">DCC / Original size (source images, Float32)</option>
            </select>
          </label>
          <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span data-i18n="panel.format">Format</span>
            <select id="exp-dlg-binary" style="width:230px;background:var(--surface-input);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:4px;padding:5px 8px;">
              <option value="glb">Binary glTF (.glb)</option>
              <option value="gltf">JSON glTF (.gltf)</option>
            </select>
          </label>
          <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span>Export scope</span>
            <select id="exp-dlg-scope" style="width:230px;background:var(--surface-input);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:4px;padding:5px 8px;">
              <option value="scene">Entire scene</option>
              <option value="world">Selection · world position</option>
              <option value="local">Selection · local coordinates</option>
            </select>
          </label>
          <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span data-i18n="panel.compression">GLB Compression</span>
            <select id="exp-dlg-compression" style="width:230px;background:var(--surface-input);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:4px;padding:5px 8px;">
              <option value="auto" selected>Auto (Float32 or lossless Meshopt)</option>
              <option value="none">None (Raw Float32)</option>
              <option value="quantize">Mesh Quantization (KHR)</option>
              <option value="quantize_webp">Quantize + WebP (lossy)</option>
            </select>
          </label>
          <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span data-i18n="panel.texture">Texture Encoding</span>
            <select id="exp-dlg-texfmt" style="width:230px;background:var(--surface-input);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:4px;padding:5px 8px;">
              <option value="auto">Auto (JPEG Color + Lossless PNG Data)</option>
              <option value="png">Lossless PNG (All Maps)</option>
              <option value="source" selected>Source PNG/JPEG or lossless PNG</option>
            </select>
          </label>
          <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span data-i18n="panel.maxTexture">Max Texture Size</span>
            <select id="exp-dlg-maxtex" style="width:230px;background:var(--surface-input);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:4px;padding:5px 8px;">
              <option value="0" selected>Original size</option>
              <option value="512">512 px</option>
              <option value="1024">1024 px</option>
              <option value="2048">2048 px</option>
            </select>
          </label>
          <div style="display:flex;flex-direction:column;gap:6px;padding:8px 10px;background:var(--surface-0);border-radius:5px;border:1px solid var(--border-base);">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
              <input id="exp-dlg-index" type="checkbox" />
              <span>Weld &amp; Index static geometries (preserves multi-material groups)</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
              <input id="exp-dlg-dedup" type="checkbox" />
              <span>Deduplicate identical PBR materials (full physical signature)</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
              <input id="exp-dlg-report" type="checkbox" />
              <span>Also download <code>export-report.json</code></span>
            </label>
          </div>
          <div id="exp-dlg-budget" style="padding:8px 10px;background:var(--surface-input);border-radius:5px;border:1px solid var(--border-base);line-height:1.5;color:var(--text-secondary);font-variant-numeric:tabular-nums;"></div>
          <div id="exp-dlg-comp-summary" style="display:none;padding:7px 10px;background:var(--semantic-ok-bg, rgba(16,185,129,0.14));border:1px solid var(--semantic-ok-border, rgba(16,185,129,0.36));border-radius:5px;color:var(--text-primary);font-size:11.5px;font-variant-numeric:tabular-nums;"></div>
          <div id="exp-dlg-status" style="font-size:11px;color:var(--semantic-warn);min-height:14px;"></div>
          <div data-i18n="panel.exportHandoff" style="font-size:11px;line-height:1.4;color:var(--text-secondary);"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;padding:10px 16px;background:var(--surface-0);border-top:1px solid var(--border-base);">
          <button id="exp-dlg-estimate" style="margin-right:auto;padding:6px 12px;background:var(--surface-2);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:4px;cursor:pointer;font-size:12px;" data-i18n="panel.estimate">Estimate Size</button>
          <button id="exp-dlg-cancel" style="padding:6px 14px;background:var(--surface-2);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:4px;cursor:pointer;font-size:12px;" data-i18n="panel.cancel">Cancel</button>
          <button id="exp-dlg-run" style="padding:6px 16px;background:var(--accent-secondary);color:var(--text-on-accent);border:none;border-radius:4px;cursor:pointer;font-size:12px;font-weight:600;" data-i18n="panel.exportModel">Export Model</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    this.overlay = overlay;

    const $ = (id) => overlay.querySelector(id);
    // An estimate belongs to one preset and selection. A late estimate for
    // DCC must never label a new Web Share export (or vice versa).
    let settingsVersion = 0;
    overlay.addEventListener('change', () => {
      settingsVersion++;
      $('#exp-dlg-comp-summary').style.display = 'none';
    });
    $('#exp-dlg-close').onclick = () => this.close();
    $('#exp-dlg-cancel').onclick = () => this.close();
    overlay.addEventListener('click', (e) => { if (e.target === overlay) this.close(); });
    $('#exp-dlg-binary').addEventListener('change', (e) => {
      const isGlb = e.target.value === 'glb';
      $('#exp-dlg-compression').disabled = !isGlb;
    });
    $('#exp-dlg-preset').addEventListener('change', (e) => {
      const p = EXPORT_PRESETS[e.target.value];
      if (!p) return;
      $('#exp-dlg-texfmt').value = p.textureFormat;
      $('#exp-dlg-compression').value = p.compression || 'none';
      $('#exp-dlg-maxtex').value = String(p.maxTextureSize);
      $('#exp-dlg-index').checked = p.indexGeometries;
      $('#exp-dlg-dedup').checked = p.deduplicateMaterials;
      this._refreshBudget();
    });

    const target = () => {
      if ($('#exp-dlg-scope').value === 'scene') return null;
      const selected = this.app.sceneManager.getSelectedObjects();
      if (selected.length !== 1) throw new Error('Select one object or group before exporting.');
      return selected[0];
    };
    const collectOptions = (signal) => {
      const binary = $('#exp-dlg-binary').value === 'glb';
      return {
        binary,
        selectionSpace: $('#exp-dlg-scope').value === 'local' ? 'local' : 'world',
        download: false,
        optimize: true,
        displayOnly: $('#exp-dlg-preset').value === 'web_share',
        textureFormat: $('#exp-dlg-texfmt').value,
        compression: binary ? ($('#exp-dlg-compression').value || 'none') : 'none',
        lossyDataMaps: false,
        maxTextureSize: Number($('#exp-dlg-maxtex').value) || undefined,
        indexGeometries: $('#exp-dlg-index').checked,
        deduplicateMaterials: $('#exp-dlg-dedup').checked,
        signal,
      };
    };

    const renderCompSummary = (res, binary) => {
      const summaryEl = $('#exp-dlg-comp-summary');
      if (!summaryEl) return;
      const stats = res?.compressionStats;
      if (binary && stats) {
        const sign = stats.savingsPct >= 0 ? '-' : '+';
        const pct = Math.abs(stats.savingsPct).toFixed(1);
        const parts = [`${formatExportBytes(stats.rawBytes)} -> ${formatExportBytes(stats.compressedBytes)} (${sign}${pct}%)`];
        const details = [];
        if (stats.meshoptCompressed) details.push(t('panel.needsMeshopt'));
        if (stats.quantizedMeshes > 0) details.push(`${stats.quantizedMeshes} mesh quantized`);
        if (stats.webpImages > 0) details.push(`${stats.webpImages} WebP`);
        const images = shareImageSize(res.shareImages,getLang()==='vi');
        if (images) {
          parts.unshift(getLang()==='vi' ? 'GLB chia sẻ trước và sau nén' : 'Shared GLB before and after compression');
          details.push(images);
        }
        if (details.length) parts.push(details.join(' · '));
        summaryEl.textContent = parts.join(' — ');
        summaryEl.style.display = 'block';
      } else if (res?.blob) {
        summaryEl.textContent = `${t('panel.estimatedRaw')} · ${formatExportBytes(res.blob.size)}`;
        summaryEl.style.display = 'block';
      }
    };

    $('#exp-dlg-estimate').onclick = async () => {
      if (this._busy || this.app?.exporter?._exportInProgress || !this.app?.exporter?.exportGLTF) return;
      this._busy = true;
      const runGen = (this._exportCancelGen = (this._exportCancelGen || 0) + 1);
      const ac = new AbortController();
      this._exportAbort = ac;
      const estBtn = $('#exp-dlg-estimate');
      const runBtn = $('#exp-dlg-run');
      estBtn.textContent = t('panel.estimating');
      estBtn.disabled = true;
      runBtn.disabled = true;
      const version = settingsVersion;
      try {
        const opts = collectOptions(ac.signal);
        const res = await this.app.exporter.exportGLTF(target(), { ...opts, download: false, quiet: true });
        if (runGen !== this._exportCancelGen || ac.signal.aborted || version !== settingsVersion) return;
        renderCompSummary(res, opts.binary);
      } catch (err) {
        if (err?.name !== 'AbortError' && version === settingsVersion && runGen === this._exportCancelGen) {
          const statusEl = $('#exp-dlg-status');
          if (statusEl) statusEl.textContent = `Estimate failed: ${err?.message || err}`;
        }
      } finally {
        if (runGen === this._exportCancelGen) {
          this._busy = false;
          this._exportAbort = null;
          estBtn.textContent = t('panel.estimate');
          estBtn.disabled = false;
          runBtn.disabled = false;
        }
      }
    };

    $('#exp-dlg-run').onclick = async () => {
      if (this._busy || this.app?.exporter?._exportInProgress || !this.app?.exporter?.exportGLTF) return;
      this._busy = true;
      const runGen = (this._exportCancelGen = (this._exportCancelGen || 0) + 1);
      const ac = new AbortController();
      this._exportAbort = ac;
      const runBtn = $('#exp-dlg-run');
      const estBtn = $('#exp-dlg-estimate');
      setExportLabel(runBtn, true);
      runBtn.disabled = true;
      estBtn.disabled = true;
      try {
        const opts = collectOptions(ac.signal);
        const binary = opts.binary;
        const t0 = performance.now();
        const subject = target();
        const res = await this.app.exporter.exportGLTF(subject, opts);
        if (runGen !== this._exportCancelGen || ac.signal.aborted) return;
        if (res?.blob) {
          this.app.exporter.triggerDownload(res.blob, res.filename || (binary ? 'blender_export.glb' : 'blender_export.gltf'));
        }
        const exportMs = Math.round(performance.now() - t0);
        if ($('#exp-dlg-report').checked) {
          const budget = this._computeBudget(subject);
          const report = {
            filename: res?.filename || (binary ? 'blender_export.glb' : 'blender_export.gltf'),
            exportedBytes: res?.blob?.size || 0,
            compressionStats: res?.compressionStats || null,
            shareImages: res?.shareImages,
            exportMs,
            options: { ...opts, signal: undefined },
            budget,
          };
          const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
          this.app.exporter.triggerDownload(blob, 'export-report.json');
        }
        this._busy = false;
        this._exportAbort = null;
        this.close();
      } catch (err) {
        if (err?.name !== 'AbortError' && runGen === this._exportCancelGen) {
          $('#exp-dlg-status').textContent = err?.message || String(err);
        }
      } finally {
        if (runGen === this._exportCancelGen) {
          this._busy = false;
          this._exportAbort = null;
          setExportLabel(runBtn, false);
          runBtn.disabled = false;
          estBtn.disabled = false;
        }
      }
    };
  }

  _computeBudget(subject = null) {
    const root = subject || this.app?.sceneManager?.rootContainer || this.app?.engine?.scene;
    return inspectSceneBudget(root, { tier: 'architecture', renderer: this.app?.engine?.renderer || null });
  }

  _refreshBudget() {
    if (!this.overlay) return;
    this.overlay.querySelector('#exp-dlg-comp-summary').style.display = 'none';
    const el = this.overlay.querySelector('#exp-dlg-budget');
    if (!el) return;
    const b = this._computeBudget();
    const color = b.status === 'ok' ? '#34d399' : (b.status === 'warn' ? '#fbbf24' : '#f87171');
    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;">
        <span data-i18n="panel.geometryStats">${t('panel.geometryStats')}</span>
        <strong>${b.uniqueTris.toLocaleString()} / ${b.renderedTris.toLocaleString()}</strong>
      </div>
      <div style="display:flex;justify-content:space-between;">
        <span data-i18n="panel.activeStats">${t('panel.activeStats')}</span>
        <strong>${b.drawCalls} · ${b.uniqueMaterials} · ${b.uniqueImages} (${b.colorMapCount}C / ${b.dataMapCount}D)</strong>
      </div>
      <div style="display:flex;justify-content:space-between;">
        <span data-i18n="panel.memoryStats">${t('panel.memoryStats')}</span>
        <strong style="color:${color};">${b.uniqueGeomMB} MB · ${b.textureVRAM_MB} MB</strong>
      </div>
      ${b.warnings.length ? `<div style="margin-top:5px;color:var(--semantic-warn);font-size:11px;">Warning: ${b.warnings[0]}</div>` : ''}
    `;
  }
}

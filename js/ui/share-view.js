import { DEFAULT_OPTIONS, serializeEmbedOptions, buildIframeSnippet } from '../embed/embed-core.js';
import { OPTION_ROWS } from './share-options.js';

export const shareViewMethods = {
  _buildDom() {
    const overlay = document.createElement('div');
    overlay.className = 'ss-backdrop';
    overlay.hidden = true;
    overlay.innerHTML = `
      <div class="ss-panel" role="dialog" aria-modal="true" aria-labelledby="ss-title">
        <div class="ss-head">
          <div>
            <h2 id="ss-title" data-i18n="panel.share">Share &amp; Embed 3D Model</h2>
            <p id="ss-sub" data-i18n="panel.shareInfo">Export the scene as .glb and generate a lightweight 3D viewer link.</p>
          </div>
          <button id="ss-close" type="button" data-i18n-aria="panel.close" aria-label="Close">×</button>
        </div>
        <div class="ss-body">
          <div class="ss-left">
            <div class="ss-title" data-i18n="panel.display">Display Options</div>
            <div class="ss-options" id="ss-options"></div>
            <label class="ss-color">Background Color <input id="ss-bg" type="color" value="${DEFAULT_OPTIONS.bg}"></label>

            <div class="ss-title" data-i18n="panel.hosted">Hosted Source</div>
            <label class="ss-field" for="ss-hosted">Public .glb URL (optional — for large models)
              <div class="ss-hosted-row">
                <input id="ss-hosted" type="url" placeholder="https://cdn.example.com/model.glb" autocomplete="off">
                <button id="ss-hosted-apply" type="button" data-i18n="panel.apply">Apply</button>
                <button id="ss-cloud-upload" type="button" title="Upload GLB to Cloud Studio for a short link">☁ Cloud</button>
              </div>
            </label>
            <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-bottom:8px;">
              <input id="ss-cloud-title" type="text" placeholder="Cloud Title (default: Shared 3D Scene)" autocomplete="off" style="flex:1 1 160px; background:#161616; color:#dcdcdc; border:1px solid #3a3a3a; border-radius:6px; padding:5px 8px; font-size:12px;">
              <label class="ss-check" style="margin:0;"><input id="ss-cloud-public" type="checkbox"><span>List publicly in community gallery (Unlisted by default)</span></label>
            </div>

            <div id="ss-warning" class="ss-warning" hidden></div>

            <div class="ss-actions">
              <button id="ss-copy-link" type="button" class="primary" disabled data-i18n="panel.copy">Copy Link</button>
              <button id="ss-copy-iframe" type="button" disabled data-i18n="panel.iframe">Copy iframe</button>
              <button id="ss-open" type="button" disabled data-i18n="panel.tab">Open New Tab</button>
              <button id="ss-download" type="button" disabled data-i18n="panel.downloadGlb">Download .glb</button>
              <button id="ss-compatible" type="button" hidden disabled data-i18n="panel.compatibleGlb">GLB without Meshopt</button>
            </div>
            <div id="ss-decoder" class="ss-note" data-i18n="panel.decoderHint" hidden></div>

            <label class="ss-field" for="ss-link"><span data-i18n="panel.shareLink">Share Link</span>
              <textarea id="ss-link" rows="3" readonly data-i18n-placeholder="panel.preparing" placeholder="Preparing…"></textarea>
            </label>
            <label class="ss-field" for="ss-iframe">Embed Code
              <textarea id="ss-iframe" rows="3" readonly data-i18n-placeholder="panel.preparing" placeholder="Preparing…"></textarea>
            </label>
            <p id="ss-status" class="ss-status" data-i18n="panel.preparing">Preparing…</p>
          </div>
          <div class="ss-right">
            <div class="ss-title" data-i18n="panel.preview">Preview</div>
            <div class="ss-preview" id="ss-preview">
              <div class="ss-preview-empty" id="ss-preview-empty" data-i18n="panel.noPreview">No preview yet</div>
            </div>
            <div class="ss-meta" id="ss-meta"></div>
            <p class="ss-note" id="ss-note"></p>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    this.overlay = overlay;
    this._dom = {
      close: overlay.querySelector('#ss-close'),
      options: overlay.querySelector('#ss-options'),
      bg: overlay.querySelector('#ss-bg'),
      hosted: overlay.querySelector('#ss-hosted'),
      hostedApply: overlay.querySelector('#ss-hosted-apply'),
      cloudUpload: overlay.querySelector('#ss-cloud-upload'),
      cloudTitle: overlay.querySelector('#ss-cloud-title'),
      cloudPublic: overlay.querySelector('#ss-cloud-public'),
      warning: overlay.querySelector('#ss-warning'),
      copyLink: overlay.querySelector('#ss-copy-link'),
      copyIframe: overlay.querySelector('#ss-copy-iframe'),
      open: overlay.querySelector('#ss-open'),
      download: overlay.querySelector('#ss-download'),
      compatible: overlay.querySelector('#ss-compatible'),
      decoder: overlay.querySelector('#ss-decoder'),
      link: overlay.querySelector('#ss-link'),
      iframe: overlay.querySelector('#ss-iframe'),
      status: overlay.querySelector('#ss-status'),
      preview: overlay.querySelector('#ss-preview'),
      meta: overlay.querySelector('#ss-meta'),
      note: overlay.querySelector('#ss-note')
    };
    this._buildOptionRows();
    this._bindDom();
  },

  _buildOptionRows() {
    const fragment = document.createDocumentFragment();
    for (const [key, label, hint] of OPTION_ROWS) {
      const row = document.createElement('label');
      row.className = 'ss-check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.key = key;
      input.checked = !!this.options[key];
      input.addEventListener('change', () => {
        this.options[key] = input.checked;
        if (key === 'transparent') this._syncBgInput();
        this._scheduleRegenerate();
      });
      const text = document.createElement('span');
      text.textContent = label;
      const small = document.createElement('small');
      small.textContent = hint;
      text.appendChild(small);
      row.append(input, text);
      fragment.appendChild(row);
    }
    this._dom.options.appendChild(fragment);
    this._syncBgInput();
  },

  _syncBgInput() {
    if (!this._dom) return;
    this._dom.bg.disabled = !!this.options.transparent;
  },

  _bindDom() {
    this._dom.close.addEventListener('click', () => this.close());
    this.overlay.addEventListener('click', (event) => {
      if (event.target === this.overlay) this.close();
    });
    this._dom.bg.addEventListener('input', () => {
      this.options.bg = this._dom.bg.value;
      this._scheduleRegenerate();
    });
    this._dom.hostedApply.addEventListener('click', () => this._applyHostedUrl());
    this._dom.cloudUpload.addEventListener('click', () => this._uploadToCloud());
    this._dom.hosted.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this._applyHostedUrl();
      }
    });
    this._dom.copyLink.addEventListener('click', () => this._copy(this.link, 'Link copied to clipboard.'));
    this._dom.copyIframe.addEventListener('click', () => {
      if (!this.link) return;
      this._copy(buildIframeSnippet(this.link, { title: '3D Model — Hunger' }), 'Embed snippet copied to clipboard.');
    });
    this._dom.open.addEventListener('click', () => {
      let target = this.link;
      if (!target && this.glbBlob) {
        const blobUrl = URL.createObjectURL(this.glbBlob);
        this._openedBlobUrls.add(blobUrl);
        const url = new URL(this._embedBaseUrl());
        url.searchParams.set('glb', blobUrl);
        for (const [key, value] of serializeEmbedOptions(this.options)) url.searchParams.set(key, value);
        target = url.toString();
      }
      if (target) window.open(target, '_blank', 'noopener');
    });
    this._dom.download.addEventListener('click', () => {
      if (!this.glbBlob) return;
      this.app.exporter?.triggerDownload(this.glbBlob, 'web-blender-share.glb');
    });
    this._dom.compatible.addEventListener('click', () => {
      if (this.compatibleBlob) this.app.exporter?.triggerDownload(this.compatibleBlob, 'web-blender-compatible.glb');
    });
  },
};

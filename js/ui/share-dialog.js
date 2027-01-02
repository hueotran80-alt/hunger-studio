// Share GLB and embed links. Keep upload, object URL ownership and teardown together.
import './panel-strings.js';
import { showPanel, hidePanel } from './panel-host.js';
import { applyTranslations, getLang, t } from '../core/i18n.js';
import { DEFAULT_OPTIONS, MAX_SHARE_BYTES, MAX_INLINE_MODEL_BYTES, encodeSharePayload, serializeEmbedOptions, buildShareUrl, buildHostedEmbedUrl, buildIframeSnippet, shareSizeVerdict, utf8ByteLength } from '../embed/embed-core.js';
import { LOCAL_HOSTS, formatBytes, shareImageSize } from './share-options.js';
import { shareViewMethods } from './share-view.js';

export class ShareDialog {
  /** @param {any} app BlenderApp instance */
  constructor(app) {
    this.app = app;
    this.overlay = null;
    this.options = { ...DEFAULT_OPTIONS };
    this.payload = '';
    this.glbBlob = null;
    this.compatibleBlob = null;
    this.hostedUrl = '';
    this.link = '';
    this.mode = 'none';
    this.busy = false;
    this._previewUrl = '';
    this._previewObjectUrl = '';
    this._openedBlobUrls = new Set();
    this._regenTimer = null;
  }

  _embedBaseUrl() {
    const url = new URL('embed.html', window.location.href);
    url.search = '';
    url.hash = '';
    return url.toString();
  }

  _applyHostedUrl() {
    const value = (this._dom.hosted.value || '').trim();
    if (!value) {
      this.hostedUrl = '';
      this._regenerate();
      return;
    }
    try {
      buildHostedEmbedUrl(this._embedBaseUrl(), value, this.options);
      this.hostedUrl = value;
      this._setStatus('Using public .glb URL.', 'ok');
      this._regenerate();
    } catch (_) {
      this.hostedUrl = '';
      this._setStatus('The .glb URL must be a public http:// or https:// address.', 'err');
    }
  }

  async _uploadToCloud() {
    if (this.busy || !this.glbBlob) return;
    const cloud = this.app.cloud;
    if (!cloud) {
      this._setStatus('CloudClient is not initialized.', 'err');
      return;
    }
    const button = this._dom.cloudUpload;
    this.busy = true;
    if (button) button.disabled = true;
    this._setStatus('Uploading GLB to Cloud…');
    try {
      const status = await cloud.status();
      if (!status.enabled) {
        this._setStatus('Cloud is not enabled on the server. See File → Cloud / Account….', 'err');
        return;
      }
      if (!cloud.isSignedIn()) {
        this._setStatus('Please sign in to Cloud (File → Cloud / Account…) before uploading.', 'err');
        return;
      }
      const limit = Number(status.limits?.maxAssetBytes) || 0;
      if (limit && this.glbBlob.size > limit) {
        this._setStatus(`GLB ${formatBytes(this.glbBlob.size)} exceeds Cloud limit ${formatBytes(limit)}.`, 'err');
        return;
      }
      const cloudTitle = (this._dom.cloudTitle?.value || '').trim() || 'Shared 3D Scene';
      const cloudPublic = Boolean(this._dom.cloudPublic?.checked);
      const result = await cloud.uploadAsset(this.glbBlob, 'web-blender-share.glb', {
        title: cloudTitle,
        category: 'scenes',
        public: cloudPublic
      });
      const asset = result.asset;
      if (!asset?.url) throw new Error('Cloud did not return an asset.');
      if (asset.public !== true) {
        this.lastPrivateAsset = asset;
        this.hostedUrl = '';
        if (this._dom.hosted) this._dom.hosted.value = '';
        this._regenerate();
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('blender:communityUpdated'));
        }
        this._setStatus(
          `Uploaded privately (${formatBytes(asset.sizeBytes)} · owner-only). Enable Public to create a share link.`,
          'ok'
        );
        return;
      }
      this.hostedUrl = cloud.absoluteUrl(asset.url);
      this._dom.hosted.value = this.hostedUrl;
      this._regenerate();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('blender:communityUpdated'));
      }
      this._setStatus(
        `Uploaded to Cloud (${formatBytes(asset.sizeBytes)}). Public link ready.`,
        'ok'
      );
    } catch (error) {
      const hint = error?.hint ? ` ${error.hint}` : '';
      this._setStatus(`Cloud upload failed: ${error.message || error}${hint}`, 'err');
    } finally {
      this.busy = false;
      if (button) button.disabled = !this.glbBlob;
    }
  }

  _scheduleRegenerate() {
    clearTimeout(this._regenTimer);
    this._regenTimer = setTimeout(() => this._regenerate(), 180);
  }

  _setStatus(text, tone = '') {
    if (!this._dom) return;
    this._dom.status.textContent = text;
    this._dom.status.className = `ss-status${tone ? ` ${tone}` : ''}`;
  }

  _blobPreviewUrl(force = false) {
    if (this._previewUrl && !force) return this._previewUrl;
    if (!this.glbBlob) return '';
    this._revokePreviewBlob();
    this._previewObjectUrl = URL.createObjectURL(this.glbBlob);
    const url = new URL(this._embedBaseUrl());
    url.searchParams.set('glb', this._previewObjectUrl);
    for (const [key, value] of serializeEmbedOptions(this.options)) url.searchParams.set(key, value);
    this._previewUrl = url.toString();
    return this._previewUrl;
  }

  _revokePreviewBlob() {
    if (this._previewObjectUrl) {
      URL.revokeObjectURL(this._previewObjectUrl);
      this._previewObjectUrl = '';
    }
    this._previewUrl = '';
  }

  _preview() {
    if (!this._dom || !this.overlay || this.overlay.hidden) return;
    const preview = this._dom.preview;
    let src = '';
    if (this.link) src = this.link;
    else if (this.glbBlob && this.mode === 'too-large') src = this._blobPreviewUrl(true);
    if (!src) return;

    const existing = preview.querySelector('iframe');
    if (existing) {
      if (existing.src !== src) existing.src = src;
      return;
    }

    preview.innerHTML = '';
    const frame = document.createElement('iframe');
    frame.src = src;
    frame.title = 'Shared model preview';
    frame.loading = 'eager';
    frame.setAttribute('allow', 'autoplay; fullscreen');
    frame.setAttribute('allowfullscreen', '');
    preview.appendChild(frame);
  }

  _regenerate() {
    if (!this._dom) return;
    const base = this._embedBaseUrl();
    let link = '';
    let mode = 'none';
    let warning = '';
    let warningTone = '';

    if (this.hostedUrl) {
      try {
        link = buildHostedEmbedUrl(base, this.hostedUrl, this.options);
        mode = 'hosted';
      } catch (error) {
        warning = error.message || 'Invalid public .glb URL.';
        warningTone = 'error';
      }
    }

    const inlineUrl = !link && this.payload ? buildShareUrl(base, this.payload, this.options) : '';
    const inlineBytes = utf8ByteLength(inlineUrl);
    const verdict = shareSizeVerdict(inlineBytes);

    if (!link && (this.payload || this.glbBlob)) {
      if (!this.payload || verdict.level === 'too-large') {
        mode = 'too-large';
        warning = (this.payload
          ? `Inline URL ${formatBytes(inlineBytes)} exceeds the ${formatBytes(MAX_SHARE_BYTES)} limit. `
          : this.glbBlob.size > MAX_INLINE_MODEL_BYTES
            ? 'The model exceeds the decoded size limit for inline links. '
            : `The model cannot fit in a ${formatBytes(MAX_SHARE_BYTES)} inline link. `) +
          'Download the GLB or provide a hosted URL. No upload was started.';
        warningTone = 'error';
      } else {
        link = inlineUrl;
        mode = 'inline';
        if (verdict.level === 'warn') {
          warning = `Link is ${formatBytes(utf8ByteLength(link))} long; some chat apps may truncate it. ` +
            'Use a public .glb URL for wider sharing.';
        }
      }
    }

    this.link = link;
    this.mode = mode;

    const hasLink = !!link;
    this._dom.link.placeholder = this._dom.iframe.placeholder = '';
    this._dom.link.value = link || '';
    this._dom.iframe.value = hasLink
      ? buildIframeSnippet(link, { title: '3D Model — Hunger' })
      : '';
    this._dom.copyLink.disabled = !hasLink;
    this._dom.copyIframe.disabled = !hasLink;
    this._dom.open.disabled = !hasLink && !this.glbBlob;
    this._dom.download.disabled = !this.glbBlob;
    this._dom.compatible.disabled = this._dom.compatible.hidden = this._dom.decoder.hidden = !this.compatibleBlob;
    this._dom.cloudUpload.disabled = !this.glbBlob || this.busy;

    if (warning) {
      this._dom.warning.hidden = false;
      this._dom.warning.className = `ss-warning${warningTone ? ` ${warningTone}` : ''}`;
      this._dom.warning.textContent = warning;
    } else {
      this._dom.warning.hidden = true;
    }

    this._preview();
    this._renderMeta();

    if ((mode === 'inline' || mode === 'hosted') && !this.busy) {
      const kind = mode === 'hosted' ? 'public URL' : 'self-contained link';
      this._setStatus(`Ready · ${kind} ${formatBytes(utf8ByteLength(link))}.`, 'ok');
    } else if (mode === 'too-large' && !this.busy) {
      this._setStatus('GLB ready for download. Inline link exceeds the size limit.', '');
    }
  }

  _renderMeta() {
    if (!this._dom) return;
    const { meshNodes, instances } = this.compressionStats || {};
    const glbSize = this.glbBlob ? this.glbBlob.size : 0;
    const linkSize = this.link ? utf8ByteLength(this.link) : 0;
    const parts = [];
    if (this.mode === 'hosted') {
      parts.push('Hosted GLB');
    } else {
      if (meshNodes) parts.push(`${meshNodes} ${meshNodes === 1 ? 'mesh' : 'meshes'}`);
      if (instances) parts.push(`${instances} ${instances === 1 ? 'instance' : 'instances'}`);
      parts.push(glbSize ? `GLB ${formatBytes(glbSize)}` : 'GLB not exported');
      if (this.compatibleBlob) parts.push('Meshopt · ' + t('panel.compatibleGlb') + ' ' + formatBytes(this.compatibleBlob.size));
      const imageSize = shareImageSize(this.compressionStats?.shareImages,getLang()==='vi');
      if (imageSize) parts.push(imageSize);
    }
    parts.push(linkSize ? `link ${formatBytes(linkSize)}` : 'no link');
    this._dom.meta.textContent = parts.join(' · ');

    const local = LOCAL_HOSTS.has(window.location.hostname);
    if (local) {
      this._dom.note.textContent = 'Running on localhost — links work on this machine only. Once deployed to a domain, links are shareable.';
    } else if (this.mode === 'hosted') {
      this._dom.note.textContent = 'Model is loaded from the public .glb URL you provided.';
    } else if (this.mode === 'too-large') {
      this._dom.note.textContent = 'Model exceeds the inline link limit: upload .glb to hosting/CDN and paste its public URL.';
    } else {
      this._dom.note.textContent = 'Model is embedded in the URL fragment and never sent to a server. For large scenes, use a public .glb URL.';
    }
  }

  async _prepare() {
    this.busy = true;
    this.payload = '';
    this.mode = 'none';
    this.compressionStats = null;
    this.link = '';
    this.hostedUrl = '';
    this.glbBlob = null;
    this.compatibleBlob = null;
    this._revokePreviewBlob();
    this._dom.hosted.value = '';
    this._dom.link.value = '';
    this._dom.iframe.value = '';
    this._dom.copyLink.disabled = true;
    this._dom.copyIframe.disabled = true;
    this._dom.download.disabled = true;
    this._dom.compatible.disabled = this._dom.compatible.hidden = this._dom.decoder.hidden = true;
    this._dom.open.disabled = true;
    this._dom.cloudUpload.disabled = true;
    this._dom.warning.hidden = true;
    this._dom.meta.textContent = '';
    this._dom.note.textContent = '';
    this._paintOptions();
    this._setStatus('Exporting scene as .glb…');

    // exportGLTF takes a detached full-resolution snapshot, including PBR
    // materials. Leave viewport modes alone while compression is pending.
    const controller = this._preparing = new AbortController();
    const { signal } = controller;
    try {
      const result = await this.app.exporter.exportGLTF(null, {
        signal,
        binary: true,
        download: false,
        filename: 'web-blender-share.glb',
        displayOnly: true,
        onlyVisible: true,
        quiet: true,
        compression: 'none', textureFormat: 'source', indexGeometries: false, deduplicateMaterials: false
      });
      if (signal.aborted) return;
      this._setStatus('Packing link…');
      const { chooseGlbDelivery } = await import('../exporters/glb-delivery.js');
      const raw = result.buffer instanceof ArrayBuffer ? result.buffer : await result.blob.arrayBuffer();
      const overhead = utf8ByteLength(buildShareUrl(this._embedBaseUrl(), 'z', this.options)) - 1;
      const delivery = await chooseGlbDelivery(raw, { signal }, buffer =>
        buffer.byteLength > MAX_INLINE_MODEL_BYTES ? null : encodeSharePayload(buffer, MAX_SHARE_BYTES - overhead));
      if (!delivery.stats.meshNodes) {
        this._setStatus('Scene has no visible geometry to share yet.', 'err');
        return;
      }
      if (signal.aborted || !this.overlay || this.overlay.hidden) return;
      // Same sanitized snapshot as the link. Never re-export the live scene
      // (which may have changed) or expose the original user's upload.
      this.compatibleBlob = delivery.stats.meshoptCompressed ? result.blob : null;
      this.glbBlob = delivery.buffer === raw ? result.blob : new Blob([delivery.buffer], { type: result.blob.type });
      this.compressionStats = {...delivery.stats, shareImages:result.shareImages};
      this.payload = delivery.payload || '';
    } catch (error) {
      if (!signal.aborted) this._setStatus(`Failed to export .glb: ${error.message || error}`, 'err');
      return;
    } finally {
      this._preparing = null;
      this.busy = false;
      // Closing and immediately reopening must never publish the old scene.
      if (signal.aborted && this.overlay && !this.overlay.hidden) void this._prepare();
    }

    this._regenerate();
  }

  _paintOptions() {
    if (!this._dom) return;
    for (const input of this._dom.options.querySelectorAll('input[data-key]')) {
      input.checked = !!this.options[input.dataset.key];
    }
    this._dom.bg.value = /^#[0-9a-f]{6}$/i.test(this.options.bg) ? this.options.bg : DEFAULT_OPTIONS.bg;
    this._syncBgInput();
  }

  async _copy(text, message) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      this._setStatus(message, 'ok');
    } catch (_) {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      let copied = false;
      try { copied = document.execCommand('copy'); } catch (_) {}
      area.remove();
      this._setStatus(copied ? message : 'Copy failed — select the text and press Ctrl/Cmd+C.', copied ? 'ok' : 'err');
    }
  }

  open() {
    if (!this.overlay) this._buildDom();
    this._paintOptions();
    applyTranslations(this.overlay);
    showPanel(this.overlay, () => this.close(), 'share');
    this.overlay.querySelector('#ss-close')?.focus?.();
    if (this.busy) return;
    this._prepare();
  }

  close() {
    if (!this.overlay) return;
    hidePanel(this.overlay);
    this._preparing?.abort();
    clearTimeout(this._regenTimer);
    const frame = this._dom?.preview?.querySelector('iframe');
    this.compatibleBlob = null;
    if (!this.busy || this._preparing) {
      this.glbBlob = this.compressionStats = null;
      this.payload = this.link = '';
      this._dom.iframe.value = this._dom.link.value = '';
    }
    if (frame) frame.src = 'about:blank';
    if (this._dom?.preview) {
      this._dom.preview.innerHTML = '<div class="ss-preview-empty" data-i18n="panel.noPreview">No preview yet</div>';
    }
    this._revokePreviewBlob();
  }

  destroy() {
    this.close();
    if (this._openedBlobUrls) {
      for (const u of this._openedBlobUrls) {
        try { URL.revokeObjectURL(u); } catch (_) {}
      }
      this._openedBlobUrls.clear();
    }
    this.overlay?.remove();
    this.overlay = null;
  }
}

Object.assign(ShareDialog.prototype, shareViewMethods);

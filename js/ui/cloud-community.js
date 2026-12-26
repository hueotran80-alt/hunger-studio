import { t } from '../core/i18n.js';
import { mergeCommunityItems } from '../cloud/community-seed.js';
import { iconSvg } from './icons.js';
import { getCommunityCatLabel, formatBytes } from './cloud-format.js';

export const cloudCommunityMethods = {
  _syncCommunityPublishCard() {
    if (!this._els) return;
    const signedIn = !!this.client?.isSignedIn();
    const uploadCost = Number(this.status?.costs?.upload_asset ?? 5);
    this._els.pubBtn.disabled = !signedIn;
    if (!signedIn) {
      this._els.pubHint.textContent = t('panel.loginFirst');
    } else if (uploadCost === 0) {
      this._els.pubHint.textContent = t('panel.public');
    } else {
      this._els.pubHint.textContent = t('panel.uploadCost').replace('{}', () => uploadCost);
    }
  },

  _captureViewportThumb() {
    const srcCanvas = this.app?.engine?.renderer?.domElement;
    if (!srcCanvas) {
      this._setStatus(t('panel.noCanvas'), 'err');
      return '';
    }
    try {
      this.app.engine?.render?.();
      const thumbCanvas = document.createElement('canvas');
      thumbCanvas.width = 256;
      thumbCanvas.height = 144;
      const ctx = thumbCanvas.getContext('2d');
      ctx.fillStyle = '#14161a';
      ctx.fillRect(0, 0, 256, 144);
      ctx.drawImage(srcCanvas, 0, 0, 256, 144);
      const dataUrl = thumbCanvas.toDataURL('image/png');
      this._pubThumbDataUrl = dataUrl;
      this._els.pubThumbPreview.src = dataUrl;
      this._els.pubThumbPreview.hidden = false;
      return dataUrl;
    } catch (_) {
      return '';
    }
  },

  async _publishToCommunity() {
    if (!this.client.isSignedIn()) {
      this._setTab('account');
      this._setStatus(t('panel.cloudFirst'), 'err');
      return;
    }
    if (!this.app?.exporter?.exportGLTF) {
      throw new Error(t('panel.notReady'));
    }
    const title = (this._els.pubTitle.value || '').trim() || 'Web Blender Scene';
    const category = this._els.pubCategory.value || 'props';
    const tags = (this._els.pubTags.value || '').split(',').map((s) => s.trim()).filter(Boolean);
    const description = (this._els.pubDesc.value || '').trim();
    const scope = this._els.pubScope.value || 'scene';
    const target = scope === 'selection'
      ? (this.app.sceneManager?.getActiveObject?.() || null)
      : null;
    if (scope === 'selection' && !target) {
      throw new Error(t('panel.choose'));
    }
    if (!this._pubThumbDataUrl) this._captureViewportThumb();

    this._setStatus(t('panel.uploading'));
    const safeFile = title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'scene';
    const glb = await this.app.exporter.exportGLTF(target, {
      binary: true,
      download: false,
      quiet: true,
      filename: `${safeFile}.glb`,
    });
    const res = await this.client.uploadAsset(glb.blob, `${safeFile}.glb`, {
      title,
      category,
      tags,
      description,
      thumbnailBase64: this._pubThumbDataUrl || undefined,
      public: true,
    });
    this._toast(t('panel.published').replace('{}', () => res.asset.title || title));
    this._els.pubDesc.value = '';
    await this._loadCommunity();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('blender:communityUpdated'));
    }
  },

  _syncCommunitySourceButtons() {
    if (!this._els?.commSources) return;
    this._els.commSources.querySelectorAll('[data-comm-source]').forEach((btn) => {
      const active = btn.dataset.commSource === this._commSourceFilter;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  },

  _assetUrl(path) {
    if (!path) return '';
    if (/^https?:\/\//i.test(path)) return path;
    if (/^\.\.?\//.test(path) && typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
      const clean = path.replace(/^\.\//, '/');
      const clientOrigin = this.client?.origin || '';
      if (clientOrigin && clientOrigin !== window.location.origin) {
        return new URL(clean, window.location.origin).toString();
      }
    }
    return this.client?.absoluteUrl ? this.client.absoluteUrl(path) : path;
  },

  async _loadCommunity() {
    if (!this._els?.communityList) return;
    const category = this._els.commFilterCat?.value || 'all';
    const q = (this._els.commSearch?.value || '').trim();
    let remoteItems = [];
    let remoteErr = null;
    if (this.client && this.status?.enabled !== false) {
      try {
        const res = await this.client.listCommunity({
          category,
          q,
          limit: 48,
        });
        remoteItems = Array.isArray(res?.items) ? res.items : [];
      } catch (error) {
        remoteItems = [];
        remoteErr = error;
      }
    }
    this.communityItems = mergeCommunityItems(remoteItems, {
      category,
      q,
      sourceFilter: this._commSourceFilter,
    });
    if (remoteErr) {
      if (this._commSourceFilter === 'community' || !this.communityItems.length) {
        this._setStatus(t('panel.communityError').replace('{}', () => remoteErr.message || remoteErr), 'err');
      } else {
        this._setStatus(t('panel.communityOffline').replace('{}', () => this.communityItems.length), 'info');
      }
    }
    this._renderCommunity();
  },

  _renderCommunity() {
    const grid = this._els?.communityList;
    if (!grid) return;
    grid.innerHTML = '';
    if (!this.communityItems.length) {
      const empty = document.createElement('div');
      empty.className = 'cp-empty';
      empty.style.gridColumn = '1 / -1';
      empty.textContent = this._commSourceFilter === 'community'
        ? t('panel.loadingAssets')
        : t('panel.noMatch');
      grid.appendChild(empty);
      return;
    }
    for (const item of this.communityItems) {
      const card = document.createElement('div');
      card.className = 'cp-comm-card';
      if (item.thumbUrl) {
        const img = document.createElement('img');
        img.className = 'cp-comm-thumb';
        img.src = this._assetUrl(item.thumbUrl);
        img.alt = item.title || item.name;
        img.loading = 'lazy';
        card.appendChild(img);
      } else {
        const placeholder = document.createElement('div');
        placeholder.className = 'cp-comm-thumb-empty';
        placeholder.innerHTML = iconSvg(item.rigged ? 'layers' : 'sparkles', { size: 18 });
        const placeholderText = document.createElement('span');
        placeholderText.textContent = `3D · ${getCommunityCatLabel(item.category)}`;
        placeholder.appendChild(placeholderText);
        card.appendChild(placeholder);
      }
      const body = document.createElement('div');
      body.className = 'cp-comm-body';
      const title = document.createElement('div');
      title.className = 'cp-name';
      title.textContent = item.title || item.name;
      body.appendChild(title);

      if (item.isFeatured || item.license || item.rigged) {
        const badges = document.createElement('div');
        badges.className = 'cp-comm-badges';
        if (item.isFeatured) {
          const featuredPill = document.createElement('span');
          featuredPill.className = 'cp-comm-pill featured';
          featuredPill.innerHTML = iconSvg('sparkles', { size: 10 });
          const featuredLabel = document.createElement('span');
          featuredLabel.textContent = 'Featured';
          featuredPill.appendChild(featuredLabel);
          badges.appendChild(featuredPill);
        }
        if (item.license) {
          const licensePill = document.createElement('span');
          licensePill.className = 'cp-comm-pill license';
          licensePill.textContent = item.license;
          badges.appendChild(licensePill);
        }
        if (item.rigged) {
          const riggedPill = document.createElement('span');
          riggedPill.className = 'cp-comm-pill rigged';
          riggedPill.innerHTML = iconSvg('layers', { size: 10 });
          const riggedLabel = document.createElement('span');
          riggedLabel.textContent = 'Rigged';
          riggedPill.appendChild(riggedLabel);
          badges.appendChild(riggedPill);
        }
        body.appendChild(badges);
      }

      const meta = document.createElement('div');
      meta.className = 'cp-meta';
      const metaPrefix = document.createTextNode(
        `${getCommunityCatLabel(item.category)} · ${item.authorName || 'Creator'} · `
      );
      const sizeSpan = document.createElement('span');
      sizeSpan.className = 'cp-tabular';
      sizeSpan.textContent = formatBytes(item.sizeBytes);
      meta.append(metaPrefix, sizeSpan);
      body.appendChild(meta);

      if (item.description) {
        const desc = document.createElement('div');
        desc.className = 'cp-muted';
        desc.style.fontSize = '11px';
        desc.textContent = item.description;
        body.appendChild(desc);
      }
      const actions = document.createElement('div');
      actions.className = 'cp-actions';
      actions.style.marginTop = 'auto';
      const imp = document.createElement('button');
      imp.className = 'cp-btn primary';
      imp.type = 'button';
      imp.dataset.commImport = item.id;
      imp.textContent = t('panel.toViewport');
      actions.appendChild(imp);
      if (item.url) {
        const share = document.createElement('button');
        share.className = 'cp-btn';
        share.type = 'button';
        share.dataset.commShare = this._assetUrl(item.url);
        share.textContent = 'Link';
        actions.appendChild(share);
      }
      if (item.isOwner) {
        const del = document.createElement('button');
        del.className = 'cp-btn danger';
        del.type = 'button';
        del.dataset.commDelete = item.id;
        del.textContent = this._confirmDeleteKey === `comm:${item.id}` ? t('panel.confirm') : t('panel.remove');
        actions.appendChild(del);
      }
      body.appendChild(actions);
      card.appendChild(body);
      grid.appendChild(card);
    }
  },

  async _importCommunityAsset(assetId) {
    const item = this.communityItems.find((x) => x.id === assetId);
    if (!item || !item.url) throw new Error(t('panel.noLink'));
    if (!this.app?.exporter?.importGLTF) throw new Error(t('panel.notReady'));
    this._setStatus(t('panel.importing').replace('{}', () => item.title || item.name));
    const url = this._assetUrl(item.url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const file = new File([blob], item.name || `${item.id}.glb`, { type: 'model/gltf-binary' });
    await this.app.exporter.importGLTF(file);
    this._toast(t('panel.imported').replace('{}', () => item.title || item.name));
    this.close();
  },

  async _deleteCommunityAsset(assetId) {
    const key = `comm:${assetId}`;
    if (this._confirmDeleteKey !== key) {
      this._confirmDeleteKey = key;
      this._renderCommunity();
      this._setStatus(t('panel.removeAsset'), 'err');
      return;
    }
    this._confirmDeleteKey = '';
    await this.client.deleteAsset(assetId);
    this._toast(t('panel.removed'));
    await this._loadCommunity();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('blender:communityUpdated'));
    }
  },

  _copyShareUrl(glbUrl) {
    const resolved = this._assetUrl(glbUrl);
    if (typeof window !== 'undefined' && window.location?.href && /^https?:/i.test(window.location.href)) {
      const base = new URL('embed.html', window.location.href);
      base.search = `?glb=${encodeURIComponent(resolved)}`;
      base.hash = '';
      this._copyText(base.toString(), 'Share link');
      return;
    }
    this._copyText(`embed.html?glb=${encodeURIComponent(resolved)}`, 'Share link');
  },
};

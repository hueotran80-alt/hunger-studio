/**
 * Web Blender Studio - Inspector / Properties Core Shell (Track 5.3 Wave 2).
 * Eager core: ModeBar, Identity, Pinned, Transform/Scrub, Quick PBR Card,
 * Mesh Stats, World, Light, Camera, Curve.
 * Lazy tabs: material, modifier, armature, data (loaded via tab-readiness.js).
 */
import { escapeHtml } from '../core/escape-html.js';
import { userPreferences } from '../core/user-preferences.js';
import { t } from '../core/i18n.js';
import {
  collectEditableMeshes,
  backupOriginalMaterialsIfNeeded,
  restoreImportedMaterials,
  createPinButtonHtml,
  bindPinToggleButtons,
  renderPinnedPropertiesSection,
  renderMaterialQuickCard,
  renderMeshStatisticsSection,
} from './inspector/pinned-section.js';
import {
  renderIdentitySection,
  renderTransformSection,
  createScrubGroupHTML,
  getDimensions,
  evaluateNumericExpression,
  setupScrubHandlers,
  updateRelatedFields,
  getCurrentPropValue,
  applyPropValue,
  emitObjectTransformed,
  notifyTransformChange,
  updateTransformFields,
  bindInspectorTransaction,
} from './inspector/transform-section.js';
import { renderWorldSection } from './inspector/world-section.js';
import { renderLightSection } from './inspector/light-section.js';
import { renderCameraSection, renderCurveSection } from './inspector/camera-curve-section.js';
import {
  VALID_TABS,
  DEFAULT_TAB_LOADERS,
  isInspectorVisible,
  stampInspectorReadiness,
  notifyInspectorReadyWaiters,
  renderInspectorLazyTab,
  openInspectorTabAndWait,
  waitForInspectorReady,
} from './inspector/tab-readiness.js';

export class Inspector {
  constructor(container, sceneManager = null) {
    this.container = typeof container === 'string' ? document.querySelector(container) : container;
    this.sceneManager = sceneManager;
    this.targetObject = null;
    this.activeTab = 'object';
    this.isEditingInput = false;
    this._disposed = false;
    this._renderGeneration = 0;
    this._loadedTabs = new Map();
    this._tabLoadPromises = new Map();
    this._tabLoaders = { ...DEFAULT_TAB_LOADERS };
    this._readyWaiters = new Set();
    this._reactIslandUnmounts = [];
    this._readyState = { tab: 'object', objectUuid: null, generation: 0, status: 'ready', error: null };

    this.initDOM();
    this.bindEvents();

    if (this.sceneManager) {
      this.setSceneManager(this.sceneManager);
    }
  }

  setSceneManager(sm) {
    this.sceneManager = sm;
    this.bindSceneEvents();
    const active = this.sceneManager.getActiveObject
      ? this.sceneManager.getActiveObject()
      : (this.sceneManager.activeObject || this.sceneManager.selectedObject);
    if (active) {
      this.setTargetObject(active);
    }
  }

  initDOM() {
    if (!this.container) return;

    this.container.innerHTML = `
      <div class="blender-properties-panel">
        <div class="properties-category-tabs" role="tablist" aria-label="Inspector Categories">
          <button type="button" role="tab" aria-selected="false" aria-label="Active Tool & Workspace" class="prop-tab-btn" data-tab="tool" title="Active Tool & Workspace">
            <svg viewBox="0 0 16 16"><path d="M14.7 1.3a1 1 0 0 0-1.4 0L10.5 4.1l1.4 1.4 2.8-2.8a1 1 0 0 0 0-1.4zM9.8 4.8L2.4 12.2l-1.4 2.8 2.8-1.4 7.4-7.4-1.4-1.4z"/></svg>
          </button>
          <button type="button" role="tab" aria-selected="false" aria-label="World Settings" class="prop-tab-btn" data-tab="world" title="World Settings">
            <svg viewBox="0 0 16 16"><path d="M8 0a8 8 0 1 0 0 16A8 8 0 0 0 8 0zm0 14.5a6.5 6.5 0 1 1 0-13 6.5 6.5 0 0 1 0 13zM2.5 8c0-.6.1-1.2.3-1.8l3 3.6v.7c0 .6.4 1 1 1v1.5A6.5 6.5 0 0 1 2.5 8z"/></svg>
          </button>
          <button type="button" role="tab" aria-selected="true" aria-label="Object Properties" class="prop-tab-btn active" data-tab="object" title="Object Properties">
            <svg viewBox="0 0 16 16"><path d="M7.5.5a1 1 0 0 1 1 0l6 3.5a1 1 0 0 1 .5.87v6.26a1 1 0 0 1-.5.87l-6 3.5a1 1 0 0 1-1 0l-6-3.5A1 1 0 0 1 1 11.13V4.87a1 1 0 0 1 .5-.87l6-3.5zM8 2.24L3.25 5 8 7.76 12.75 5 8 2.24zM2.5 6.44v4.54L7.25 13.7v-4.54L2.5 6.44zm11 0l-4.75 2.72v4.54l4.75-2.72V6.44z"/></svg>
          </button>
          <button type="button" role="tab" aria-selected="false" aria-label="Modifiers" class="prop-tab-btn" data-tab="modifier" title="Modifiers">
            <svg viewBox="0 0 16 16"><path d="M14.7 10.3l-2.4-2.4c.2-.6.2-1.2 0-1.8l2.4-2.4a1 1 0 0 0 0-1.4l-1.4-1.4a1 1 0 0 0-1.4 0L9.5 3.3c-.6-.2-1.2-.2-1.8 0L5.3.9a1 1 0 0 0-1.4 0L2.5 2.3a1 1 0 0 0 0 1.4l2.4 2.4c-.2.6-.2 1.2 0 1.8L2.5 10.3a1 1 0 0 0 0 1.4l1.4 1.4a1 1 0 0 0 1.4 0l2.4-2.4c.6.2 1.2.2 1.8 0l2.4 2.4a1 1 0 0 0 1.4 0l1.4-1.4a1 1 0 0 0 0-1.4zM8 9.5A1.5 1.5 0 1 1 8 6.5a1.5 1.5 0 0 1 0 3z"/></svg>
          </button>
          <button type="button" role="tab" aria-selected="false" aria-label="Material Properties" class="prop-tab-btn" data-tab="material" title="Material Properties">
            <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5" fill="none"/><path d="M8 1.5a6.5 6.5 0 0 1 6.5 6.5H8V1.5z"/></svg>
          </button>
          <button type="button" role="tab" aria-selected="false" aria-label="Armature & Bone Posing" class="prop-tab-btn" data-tab="armature" title="Armature &amp; Bone Posing">
            <svg viewBox="0 0 16 16"><path fill="currentColor" d="M12 2a2 2 0 1 0 2 2 2 2 0 0 0-2-2zm-1 6h2v6h-2zM5 8h2v6H5zm3-3h2v11H8z"/></svg>
          </button>
          <button type="button" role="tab" aria-selected="false" aria-label="Mesh Data" class="prop-tab-btn" data-tab="data" title="Mesh Data">
            <svg viewBox="0 0 16 16"><path d="M1 3a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V3zm2-1a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V3a1 1 0 0 0-1-1H3zm2 3h6v1H5V5zm0 3h6v1H5V8zm0 3h4v1H5v-1z"/></svg>
          </button>
        </div>

        <div class="properties-content" id="properties-content-body">
          <div class="empty-inspector-msg">No object selected</div>
        </div>
      </div>
    `;

    this.contentBody = this.container.querySelector('#properties-content-body');
  }

  _syncTabButtons(tabName) {
    if (!this.container?.querySelectorAll) return;
    this.container.querySelectorAll('.prop-tab-btn').forEach((btn) => {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }

  openTab(tabName) {
    if (!VALID_TABS.has(tabName)) return false;
    this.activeTab = tabName;
    this._syncTabButtons(tabName);
    if (tabName === 'modifier') window.app?._warmGeometry?.();
    this.render();
    return true;
  }

  openTabAndWait(tabName, opts = {}) { return openInspectorTabAndWait(this, tabName, opts); }
  whenReady(opts = {}) { return waitForInspectorReady(this, opts); }
  _isPanelVisible() { return isInspectorVisible(this); }
  _notifyReadyWaiters() { return notifyInspectorReadyWaiters(this); }

  bindEvents() {
    if (!this.container?.querySelectorAll) return;
    this.container.querySelectorAll('.prop-tab-btn').forEach((tab) => {
      tab.addEventListener('click', () => this.openTab(tab.dataset.tab));
    });

    if (!this._unsubUserPrefs && userPreferences?.onChange) {
      this._unsubUserPrefs = userPreferences.onChange((prefs) => {
        const panelEl = this.container?.querySelector('.blender-properties-panel');
        if (panelEl) panelEl.classList.toggle('inspector-simple-mode', prefs?.inspectorMode === 'simple');
        if (!this.isEditingInput) this.queueRender();
      });
    }
  }

  bindSceneEvents() {
    if (!this.sceneManager) return;

    if (typeof this.sceneManager.on === 'function' && this._boundSm !== this.sceneManager) {
      this._boundSm = this.sceneManager;
      this.sceneManager.on('selectionChanged', (payload) => this.setTargetObject(payload?.active || null));
      this.sceneManager.on('objectRenamed', (payload) => {
        if (this.targetObject && (this.targetObject === payload?.object || this.targetObject.uuid === payload?.object?.uuid)) {
          const input = this.contentBody?.querySelector('.prop-object-name-input');
          if (input && document.activeElement !== input) input.value = payload.newName || this.targetObject.name;
        }
      });
      this.sceneManager.on('transformChanged', (obj) => {
        if (this.targetObject && (this.targetObject === obj || this.targetObject.uuid === obj?.uuid)) this.updateTransformFields();
      });
      this.sceneManager.on('historyChanged', (payload) => {
        if (payload?.action === 'undo' || payload?.action === 'redo') {
          this.isEditingInput = false;
          this.render();
        } else if (!this.isEditingInput && payload?.command?.description && !String(payload.command.description).startsWith('Inspector:')) {
          this.queueRender();
        }
      });
      this.sceneManager.on('sceneChanged', (payload) => {
        if (!this.isEditingInput && payload?.source && !String(payload.source).startsWith('inspector:')) this.queueRender();
      });
    }

    if (this._boundWindowEvents || typeof window === 'undefined') return;
    this._boundWindowEvents = true;

    window.addEventListener('blender:material-changed', () => {
      if ((this.activeTab === 'material' || this.activeTab === 'object') && !this.isEditingInput) this.queueRender();
    });
    window.addEventListener('blender:textureUpdated', () => {
      if (this.activeTab === 'material' && !this.isEditingInput) this.queueRender();
    });
    window.addEventListener('blender:objectSelected', (e) => this.setTargetObject(e.detail));
    window.addEventListener('blender:transformChanged', (e) => {
      if (this.targetObject && (this.targetObject === e.detail || this.targetObject.uuid === e.detail?.uuid)) this.updateTransformFields();
    });
    window.addEventListener('blender:geometryChanged', (e) => {
      if (this.targetObject && (this.targetObject === e.detail || this.targetObject.uuid === e.detail?.uuid)) {
        if (this.activeTab === 'data' || this.activeTab === 'object') this.render();
      }
    });
    window.addEventListener('blender:cameraChanged', () => {
      if (this.targetObject && window.cameraManager?.getCameraEntry(this.targetObject) && !this.isEditingInput) this.render();
    });
    window.addEventListener('blender:bone-selected', (e) => {
      if (e.detail?.bone) {
        this.selectedBone = e.detail.bone;
        if (this.activeTab === 'armature') this.render();
      }
    });

    const refreshArmatureTab = () => { if (this.activeTab === 'armature' && !this.isEditingInput) this.render(); };
    window.addEventListener('blender:edit-bone-mode-changed', refreshArmatureTab);
    window.addEventListener('blender:edit-bone-updated', refreshArmatureTab);
    window.addEventListener('blender:weight-paint-mode-changed', refreshArmatureTab);
    window.addEventListener('blender:mesh-skinned', (e) => {
      if (e.detail?.skinnedMesh) this.targetObject = e.detail.skinnedMesh;
      refreshArmatureTab();
    });
    window.addEventListener('blender:weight-brush-changed', (e) => {
      if (this.activeTab !== 'armature' || !this.contentBody || !e.detail) return;
      const b = e.detail;
      const setVal = (sel, val) => { const el = this.contentBody.querySelector(sel); if (el && document.activeElement !== el) el.value = String(val); };
      setVal('#insp-wp-mode', b.mode);
      setVal('#insp-wp-radius', b.radius);
      setVal('#insp-wp-strength', b.strength);
      const radVal = this.contentBody.querySelector('#insp-wp-radius-val');
      const strVal = this.contentBody.querySelector('#insp-wp-strength-val');
      const mirEl = this.contentBody.querySelector('#insp-wp-mirror');
      if (radVal) radVal.textContent = Number(b.radius).toFixed(2);
      if (strVal) strVal.textContent = Number(b.strength).toFixed(2);
      if (mirEl) mirEl.checked = !!b.symmetryX;
    });
  }

  _registerReactIslandUnmount(fn) {
    if (typeof fn === 'function') this._reactIslandUnmounts.push(fn);
  }

  _unmountReactIslands() {
    while (this._reactIslandUnmounts.length > 0) {
      const fn = this._reactIslandUnmounts.pop();
      try { fn(); } catch (_) {}
    }
  }

  setTargetObject(obj) {
    if (obj !== this.targetObject) {
      // Close a live numeric edit while its original owner is still selected.
      this.container?.querySelector?.('.scrub-input:focus')?.blur();
      this._procPbrAbort?.abort?.();
      this._procPbrAbort = null;
      this._procPbrGen = (this._procPbrGen || 0) + 1;
    }
    this.targetObject = obj;
    notifyInspectorReadyWaiters(this);
    this.queueRender();
  }

  queueRender() {
    if (this._renderQueued) return;
    this._renderQueued = true;
    const schedule = (typeof window !== 'undefined' && window.requestAnimationFrame)
      ? window.requestAnimationFrame.bind(window)
      : (cb) => setTimeout(cb, 16);
    schedule(() => {
      this._renderQueued = false;
      this.render();
    });
  }

  update(obj) {
    if (obj) this.targetObject = obj;
    this.render();
  }

  render() {
    if (!this.contentBody || this._disposed) return;

    this._unmountReactIslands();
    const generation = ++this._renderGeneration;

    const inspectorMode = userPreferences.get('inspectorMode') || 'pro';
    const panelEl = this.container?.querySelector('.blender-properties-panel');
    if (panelEl) panelEl.classList.toggle('inspector-simple-mode', inspectorMode === 'simple');

    const currentTargetUuid = this.targetObject?.uuid || null;
    if (this.activeTab !== 'material' || currentTargetUuid !== this._lastPbrTargetUuid) {
      this._procPbrAbort?.abort?.();
      this._procPbrAbort = null;
      this._procPbrGen = (this._procPbrGen || 0) + 1;
      this._lastPbrTargetUuid = currentTargetUuid;
    }

    this.contentBody.innerHTML = '';

    if (this.activeTab === 'world') {
      this.renderInspectorModeBar();
      renderWorldSection(this);
      this._applySimpleModeVisibility();
      stampInspectorReadiness(this, 'ready', generation, null);
      return;
    }

    if (!this.targetObject) {
      this.renderInspectorModeBar();
      const emptyWrap = document.createElement('div');
      emptyWrap.className = 'empty-inspector-msg';
      emptyWrap.innerHTML = `
        <svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor" style="opacity: 0.3; margin-bottom: 8px;">
          <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>
        </svg>
        <div>Select an object in the 3D Viewport or Outliner to view and edit its properties.</div>
      `;
      this.contentBody.appendChild(emptyWrap);
      stampInspectorReadiness(this, 'ready', generation, null);
      return;
    }

    this.renderInspectorModeBar();
    renderIdentitySection(this);
    renderPinnedPropertiesSection(this);

    const cameraEntry = typeof window !== 'undefined' ? window.cameraManager?.getCameraEntry(this.targetObject) : null;
    if (cameraEntry) {
      if (this.activeTab === 'object' || this.activeTab === 'tool' || this.activeTab === 'data') {
        renderTransformSection(this);
        renderCameraSection(this, cameraEntry);
      }
      this._applySimpleModeVisibility();
      stampInspectorReadiness(this, 'ready', generation, null);
      return;
    }

    if (this.targetObject.isLight) {
      if (this.activeTab === 'object' || this.activeTab === 'tool') {
        renderTransformSection(this);
        renderLightSection(this, this.targetObject);
      } else if (this.activeTab === 'data') {
        renderLightSection(this, this.targetObject);
      } else if (this.activeTab === 'modifier' || this.activeTab === 'armature') {
        renderInspectorLazyTab(this, this.activeTab, generation);
        return;
      } else {
        this.contentBody.insertAdjacentHTML('beforeend', `<div class="empty-inspector-msg">Selected light does not support mesh ${escapeHtml(this.activeTab)} properties.</div>`);
      }
      this._applySimpleModeVisibility();
      stampInspectorReadiness(this, 'ready', generation, null);
      return;
    }

    if (this.activeTab === 'object' || this.activeTab === 'tool') {
      const isImageObj = Boolean(this.targetObject.userData?.isImageObject);
      const groupEditableMeshes = (!this.targetObject.isMesh && !this.targetObject.userData?.isScatterGroup)
        ? collectEditableMeshes(this.targetObject)
        : [];
      renderTransformSection(this);
      if (isImageObj) {
        renderInspectorLazyTab(this, 'data', generation);
        return;
      }
      if (this.targetObject.isMesh) {
        if (this.targetObject.userData?.curveData) renderCurveSection(this);
        renderMaterialQuickCard(this);
        renderMeshStatisticsSection(this);
      } else if (groupEditableMeshes.length > 0) {
        renderMaterialQuickCard(this);
      }
      this._applySimpleModeVisibility();
      stampInspectorReadiness(this, 'ready', generation, null);
      return;
    }

    if (this.activeTab === 'material' || this.activeTab === 'data' || this.activeTab === 'modifier' || this.activeTab === 'armature') {
      renderInspectorLazyTab(this, this.activeTab, generation);
      return;
    }

    this._applySimpleModeVisibility();
    stampInspectorReadiness(this, 'ready', generation, null);
  }

  renderInspectorModeBar() {
    if (!this.contentBody) return;
    const mode = userPreferences.get('inspectorMode') || 'pro';
    const bar = document.createElement('div');
    bar.className = 'inspector-mode-bar';
    bar.innerHTML = `
      <span class="inspector-mode-label">${escapeHtml(t('insp.modeLabel', 'Mode'))}</span>
      <div class="inspector-mode-seg" role="group" aria-label="${escapeHtml(t('insp.modeLabel', 'Inspector Mode'))}">
        <button type="button" class="inspector-mode-btn ${mode === 'simple' ? 'active' : ''}" data-inspector-mode="simple" aria-pressed="${mode === 'simple'}">${escapeHtml(t('insp.simple', 'Simple'))}</button>
        <button type="button" class="inspector-mode-btn ${mode === 'pro' ? 'active' : ''}" data-inspector-mode="pro" aria-pressed="${mode === 'pro'}">${escapeHtml(t('insp.pro', 'Pro'))}</button>
      </div>
    `;
    bar.querySelectorAll('[data-inspector-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.inspectorMode;
        if (nextMode !== userPreferences.get('inspectorMode')) {
          userPreferences.update({ inspectorMode: nextMode });
          this.render();
        }
      });
    });
    this.contentBody.appendChild(bar);
  }

  _applySimpleModeVisibility() {
    if (!this.contentBody) return;
    const mode = userPreferences.get('inspectorMode') || 'pro';
    const proCards = this.contentBody.querySelectorAll('.prop-card[data-complexity="pro"], .prop-card-advanced');
    if (mode !== 'simple') {
      proCards.forEach((c) => { c.hidden = false; });
      return;
    }
    let hiddenCount = 0;
    proCards.forEach((c) => { c.hidden = true; hiddenCount++; });
    if (hiddenCount > 0) {
      const banner = document.createElement('div');
      banner.className = 'inspector-pro-switch-banner';
      banner.innerHTML = `
        <span>${escapeHtml(t('insp.proHiddenHint', 'Advanced technical panels are hidden in Simple mode.'))}</span>
        <button type="button" class="inspector-pro-switch-btn">${escapeHtml(t('insp.switchToPro', 'Switch to Pro for advanced settings'))}</button>
      `;
      banner.querySelector('.inspector-pro-switch-btn')?.addEventListener('click', () => {
        userPreferences.update({ inspectorMode: 'pro' });
        this.render();
      });
      this.contentBody.appendChild(banner);
    }
  }

  createCard(title, defaultOpen = true) {
    const card = document.createElement('div');
    card.className = `prop-card ${defaultOpen ? '' : 'collapsed'}`;

    const header = document.createElement('div');
    header.className = 'prop-card-header';
    header.innerHTML = `<div class="prop-card-title"><span class="prop-card-arrow">&#9662;</span><span>${title}</span></div>`;

    const body = document.createElement('div');
    body.className = 'prop-card-body';

    header.addEventListener('click', () => card.classList.toggle('collapsed'));
    card.appendChild(header);
    card.appendChild(body);
    return { card, header, body };
  }

  dispose() {
    this._disposed = true;
    this._renderGeneration += 1;
    this._procPbrAbort?.abort?.();
    this._procPbrAbort = null;
    this._unmountReactIslands();
    this._unsubUserPrefs?.();
    this._unsubUserPrefs = null;
    notifyInspectorReadyWaiters(this);
  }

  _createPinButtonHtml(propId, label = '') { return createPinButtonHtml(propId, label); }
  _bindPinToggleButtons(container) { return bindPinToggleButtons(this, container); }
  _collectEditableMeshes(rootObj = this.targetObject) { return collectEditableMeshes(rootObj); }
  _backupOriginalMaterialsIfNeeded(meshes) { return backupOriginalMaterialsIfNeeded(meshes); }
  _restoreImportedMaterials(rootObj = this.targetObject) { return restoreImportedMaterials(this, rootObj); }
  createScrubGroupHTML(property, axis, value, unit) { return createScrubGroupHTML(property, axis, value, unit); }
  getDimensions(obj) { return getDimensions(obj); }
  _evaluateNumericExpression(expr, fallback = 0) { return evaluateNumericExpression(expr, fallback); }
  setupScrubHandlers(containerEl) { return setupScrubHandlers(this, containerEl); }
  updateRelatedFields(changedProp) { return updateRelatedFields(this, changedProp); }
  getCurrentPropValue(prop, axis) { return getCurrentPropValue(this, prop, axis); }
  applyPropValue(prop, axis, val) { return applyPropValue(this, prop, axis, val); }
  _emitObjectTransformed(phase = 'interactive', force = false) { return emitObjectTransformed(this, phase, force); }
  notifyTransformChange() { return notifyTransformChange(this); }
  updateTransformFields() { return updateTransformFields(this); }
  _bindInspectorTransaction(el, label, capture, apply, restore, opts) { return bindInspectorTransaction(this, el, label, capture, apply, restore, opts); }
  renderMeshStatisticsSection() { return renderMeshStatisticsSection(this); }
  renderCurveSection() { return renderCurveSection(this); }
  renderWorldSection() { return renderWorldSection(this); }
  renderTransformSection() { return renderTransformSection(this); }
  renderCameraSection(entry) { return renderCameraSection(this, entry); }
  renderLightSection(light) { return renderLightSection(this, light); }
}

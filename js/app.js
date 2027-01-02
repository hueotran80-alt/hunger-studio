import {bindMenuKeys} from './ui/shell-focus.js';
import {preparePanel, showPanel, hidePanel} from './ui/panel-host.js';
import {requestDecision} from './ui/decision.js';
/**
 * Web Blender Studio - Main Application Controller
 * Coordinates Three.js Engine, SceneManager, Outliner, Inspector,
 * Rapid 3D DSL Scripting Engine, Exporters, and AI Copilot.
 */

import * as THREE from 'three';
import { Engine } from './core/engine.js';
import { SceneManager } from './core/scene-manager.js';
import { UnifiedHistoryBus } from './core/history-bus.js';
import { CommandRegistry } from './core/command-registry.js';
import { registerCoreExporters } from './exporters/export-pipeline.js';
import { syncAgentToolsToRegistry } from './agent/agent-registry-sync.js';
import { MatCapStudio } from './core/matcap-studio.js';
import { EnvironmentStudio } from './core/environment-studio.js';
import { ShadingPopoverUI } from './ui/shading-popover.js';
import { Outliner } from './ui/outliner.js';
import { ViewportBudgetHUD } from './ui/viewport-budget-hud.js';
import { ViewportStatsController } from './ui/viewport-stats.js';
import { studio } from './scripting/rapid-api.js';
import * as Modifiers from './core/modifiers.js';
import { StudioBridge } from './core/studio-bridge.js';
import { MaterialStudio } from './core/material-studio.js';
import { dataBlockRegistry } from './core/data-blocks.js';
import { blobStore } from './core/blob-store.js';
import { CameraManager } from './core/camera-manager.js';
import { CloudClient } from './cloud/cloud-client.js';
import { ProjectSession } from './ui/project-session.js';
import { hasModalOverlay, isTextEntryTarget, hasGraphFocus, MODAL_SELECTOR } from './core/interaction-guard.js';
import { modalTransformManager } from './core/modal-transform.js';
import { resolveEditableMesh, syncViewportModeOptions, switchViewportMode } from './core/mode-resolver.js';
import { bindLightHelpers } from './core/light-helper.js';
import { getSharedVoiceCoordinator } from './ai/voice-wake-router.js';
import { telemetry } from './core/telemetry.js';
import { getLang, setLang, toggleLang, applyTranslations, onLangChange, t } from './core/i18n.js';
import { userPreferences, keyEventToCombo, formatKeyComboForPlatform } from './core/user-preferences.js';
import { resolveTemplateFromSearch } from './animation/motion-templates.js';
import {
  saveDraft,
  loadDraft,
  clearDraft,
  startAutosave,
  beginAutosaveSession,
  listCheckpoints,
  loadCheckpoint,
} from './core/autosave.js';

// Yield a task (including in background tabs) without blocking input or paint.
function yieldToInput() {
  return globalThis.scheduler?.postTask?.(() => {}, { priority: 'background' }) ?? new Promise(resolve => setTimeout(resolve, 0));
}

function sizeMotionDock() {
  const dock = document.getElementById('bottom-dock');
  if (!dock) return;
  const height = Math.round(Math.min(window.innerHeight * 0.56, 480));
  dock.style.height = (height < 420 ? Math.round(Math.min(window.innerHeight * 0.62, 560)) : height) + 'px';
}

class BlenderApp {
  constructor() {
    this.engine = null;
    this.sceneManager = null;
    this.editMode = null;
    this.sculptMode = null;
    this.cameraManager = null;
    this.matcapStudio = null;
    this.environmentStudio = null;
    this.shadingPopover = null;
    this.noShaderModeActive = false;
    this.outliner = null;
    this.inspector = null;
    this.codeEditor = null;
    this.exporter = null;
    this.aiCopilot = null;
    this.timelineEngine = null;
    this.timelineUI = null;
    this.materialStudio = null;
    this.rigSystem = null;
    this.materialShelf = null;
    this.poseShelf = null;
    this.modalTransform = modalTransformManager;
    this.graphEditor = null;
    this.uvEditor = null;
    this.mocapUI = null;
    this.cloud = null;
    this.cloudPanel = null;
    this.userPreferences = userPreferences;
    this.preferencesDialog = null;
    this.commandPalette = null;

    this.currentTransformMode = 'translate';
    this.currentShadingMode = 'solid';
    this.currentWorkspace = 'layout';
    this.isPlaying = false;
    this.currentFrame = 0;
    this._workspaceRequest = 0;
    this._advancedLoaded = false;
    this._advancedPromise = null;

    this.init();
  }

  _installStaleBundleBanner() {
    if (typeof window === 'undefined' || this._staleBundleBound) return;
    this._staleBundleBound = true;
    window.addEventListener('studio:staleBundle', () => {
      if (document.getElementById('hunger-stale-bundle-banner')) return;
      const bar = document.createElement('div');
      bar.id = 'hunger-stale-bundle-banner';
      bar.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:99999;display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:8px;background:#1b2130;color:#f3f6fc;border:1px solid #f97316;box-shadow:0 10px 30px rgba(0,0,0,0.55);font:12.5px Inter,system-ui,sans-serif;';
      bar.innerHTML = '<span><strong>Hunger Studio vừa cập nhật phiên bản mới.</strong> Tải lại trang để dùng AI Copilot &amp; Worker mới nhất.</span><button type="button" id="btn-stale-reload" style="padding:5px 11px;border:none;border-radius:6px;background:#f97316;color:#fff;font-weight:600;cursor:pointer;">Tải lại ngay</button>';
      document.body.appendChild(bar);
      bar.querySelector('#btn-stale-reload')?.addEventListener('click', () => window.location.reload());
    });
  }

  async init() {
    console.log('[BlenderApp] Initializing Hunger 3D Studio...');

    const urlParams = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
    const requestedWorkspace = (urlParams.get('workspace') || urlParams.get('mode') || '').trim().toLowerCase();
    const initialTemplate = resolveTemplateFromSearch(typeof window !== 'undefined' ? window.location.search : '');
    const startInMotionMode = requestedWorkspace === 'motion' || Boolean(initialTemplate);
    this.currentWorkspace = startInMotionMode ? 'motion' : 'layout';
    if (startInMotionMode) {
      // Size the first render target for Motion, before creating the renderer.
      document.body.classList.add('workspace-motion');
      sizeMotionDock();
    }

    // Fetch only this workspace's critical modules while the viewport initializes.
    const coreModules = startInMotionMode
      ? Promise.all([
          import('./animation/timeline-engine.js'),
          import('./animation/timeline-ui.js'),
          import('./exporters/export-import.js'),
          import('./animation/rig-system.js'),
          import('./ui/mocap-ui.js'),
        ])
      : Promise.all([
        import('./ui/inspector.js'),
        import('./core/edit-mode.js'),
        import('./animation/timeline-engine.js'),
        import('./animation/timeline-ui.js'),
        import('./simulation/simulation-manager.js'),
        import('./exporters/export-import.js'),
        import('./animation/rig-system.js'),
        import('./ui/material-shelf.js'),
        import('./scripting/code-editor.js'),
      ]);

    try {
      telemetry.workspace = this.currentWorkspace;
      telemetry.installGlobalHandlers();
      this.userPreferences.applyToDOM(document);
      window.userPreferences = this.userPreferences;
      window.hungerI18n = { getLang, setLang, toggleLang, applyTranslations, onLangChange, t };
      window.hungerTelemetry = telemetry;
      this._installStaleBundleBanner();
      // Engine observes the viewport itself. Older browsers need an explicit resize.
      if (!window.ResizeObserver) {
        this.userPreferences.onChange(() => requestAnimationFrame(() => this.engine?.onResize?.()));
      }
    } catch (_) {}

    // Expose THREE globally to window
    window.THREE = THREE;
    window.Modifiers = Modifiers;

    try {
      // 1. Initialize 3D Engine
      const viewportContainer = document.getElementById('viewport-canvas-host');
      this.engine = new Engine({
        container: viewportContainer,
        clearColor: 0x282828,
        fov: 50
      });
      const loading = document.getElementById('viewport-loading');
      const stop = this.engine.onAfterRender(() => {
        loading?.remove();
        stop();
      });
      this.engine.rendererReadyPromise.then(() => {
        if (loading && !this.engine._rendererReady) {
          loading.textContent = getLang() === 'vi' ? 'Không thể mở khung nhìn 3D' : 'Could not start 3D view';
        }
      });
      window.engine = this.engine;
      window.studioEngine = this.engine;
      window.scene = this.engine.scene;
      window.camera = this.engine.camera;
      window.renderer = this.engine.renderer;
      window.lodManager = this.engine.lodManager;
      window.viewportGovernor = this.engine.viewportGovernor;
      window.instancingSystem = this.engine.instancingSystem;
    } catch (e) {
      console.error('[BlenderApp] Engine init error:', e);
    }

    try {
      // 2. Initialize Scene Manager & Camera Manager
      if (this.engine) {
        this.sceneManager = new SceneManager(this.engine.scene);
        this.engine.attachSceneManager(this.sceneManager);
        window.sceneManager = this.sceneManager;

        this.historyBus = new UnifiedHistoryBus(this.sceneManager);
        window.historyBus = this.historyBus;

        this.commandRegistry = new CommandRegistry({ historyBus: this.historyBus });
        window.commandRegistry = this.commandRegistry;
        this._registerCoreRegistryEntries();

        this.cameraManager = new CameraManager(this.engine, { sceneManager: this.sceneManager });
        window.cameraManager = this.cameraManager;

        bindLightHelpers(this.sceneManager);
      }
    } catch (e) {
      console.error('[BlenderApp] SceneManager init error:', e);
    }

    try {
      // 3. Initialize Rapid 3D Modeling DSL
      studio.init({
        scene: this.engine ? this.engine.scene : null,
        camera: this.engine ? this.engine.camera : null,
        renderer: this.engine ? this.engine.renderer : null,
        THREE: THREE,
        sceneManager: this.sceneManager,
        logger: (msg, type) => {
          if (this.codeEditor) this.codeEditor.log(type || 'info', msg);
        }
      });
      window.studio = studio;
      window.bpy = studio.bpy;
    } catch (e) {
      console.error('[BlenderApp] Studio DSL init error:', e);
    }

    try {
      // 4. Initialize Outliner (Inspector loads in parallel split chunk below)
      if (this.sceneManager) {
        this.outliner = new Outliner('#outliner-container', this.sceneManager);
        window.outliner = this.outliner;
      }
    } catch (e) {
      console.error('[BlenderApp] Outliner init error:', e);
    }

    try {
      // 6b. Cloud API client (CloudPanel UI loads on first use)
      this.cloud = new CloudClient();
      window.cloudClient = this.cloud;
    } catch (e) {
      console.error('[BlenderApp] Cloud init error:', e);
    }

    try {
      // 8. Initialize MatCap Studio & Environment Studio
      if (this.engine) {
        this.matcapStudio = new MatCapStudio({
          scene: this.engine.scene,
          sceneManager: this.sceneManager
        });
        window.matcapStudio = this.matcapStudio;
        this.engine.matcapStudio = this.matcapStudio;

        this.environmentStudio = new EnvironmentStudio({
          scene: this.engine.scene,
          camera: this.engine.camera,
          lights: this.engine.lights,
          renderer: this.engine.renderer,
          engine: this.engine
        });
        window.environmentStudio = this.environmentStudio;
        this.engine.environmentStudio = this.environmentStudio;
        // Never let the cyclorama wall block the viewport when orbiting behind/aside it.
        if (typeof this.engine.addRenderCallback === 'function') {
          this.engine.addRenderCallback(
            () => this.environmentStudio.updateBackdropVisibility(this.engine.camera),
            { passive: true }
          );
        }

        this.shadingPopover = new ShadingPopoverUI({
          matcapStudio: this.matcapStudio,
          environmentStudio: this.environmentStudio,
          app: this
        });
        window.shadingPopover = this.shadingPopover;
      }
    } catch (e) {
      console.error('[BlenderApp] MatCap/Environment Studio init error:', e);
    }

    try {
      // 11. Initialize PBR Material Studio
      if (this.engine) {
        this.materialStudio = new MaterialStudio({ scene: this.engine.scene, sceneManager: this.sceneManager, THREE });
        window.materialStudio = this.materialStudio;
      }
    } catch (e) {
      console.error('[BlenderApp] MaterialStudio init error:', e);
    }

    // Create default Cube + Camera before awaiting coreModules so WebGPU compileAsync
    // always compiles the real default scene instead of an empty scene on fast hardware GPUs.
    let defaultSceneCreated = false;
    if (!startInMotionMode && this.sceneManager) {
      try {
        this._createDefaultScene();
        defaultSceneCreated = true;
      } catch (e) { console.error('[BlenderApp] Default scene error:', e); }
    }

    try {
      window.voiceCoordinator = getSharedVoiceCoordinator();
    } catch (_) {}

    // 11b. 2-Phase Lazy Boot:
    // - In Motion workspace (`?workspace=motion` or `?template=...`), load ONLY the lean Motion core
    //   (Timeline, Exporter, RigSystem, MocapUI) so initial interactive load stays fast on 4G and
    //   heavy DCC/CAD/Sculpt/UV/Shader/STEM/AI chunks stay unloaded until the user clicks "Advanced".
    // - In full Studio mode, load critical interactive core first, mark interactive, then hydrate
    //   secondary panels asynchronously.
    try {
      if (startInMotionMode) {
        const [
          { TimelineEngine },
          { TimelineUI },
          { StudioExporter },
          { RigSystem },
          { MocapUI },
        ] = await coreModules;

        this.timelineEngine = new TimelineEngine({
          fps: 30,
          startFrame: 0,
          endFrame: 250,
          defaultInterpolation: 'smooth'
        });
        if (this.engine && this.sceneManager) {
          this.timelineEngine.bindEngine(this.engine, this.sceneManager);
        }
        window.timelineEngine = this.timelineEngine;

        const timelineContainer = document.getElementById('dock-timeline');
        if (timelineContainer) {
          this.timelineUI = new TimelineUI(timelineContainer, this.timelineEngine, this.sceneManager);
          window.timelineUI = this.timelineUI;
        }
        if (this.engine) {
          this.exporter = new StudioExporter(this.engine);
          if (this.sceneManager) this.exporter.bindSceneManager(this.sceneManager);
          window.exporter = this.exporter;
          this.exporter.setupUniversalDragAndDrop(document.getElementById('viewport-canvas-host'));
          this.shareDialog = null;

          this.rigSystem = new RigSystem({
            scene: this.engine.scene,
            engine: this.engine,
            sceneManager: this.sceneManager,
            THREE,
          });
          window.rigSystem = this.rigSystem;
        }
        this.mocapUI = new MocapUI(this);
        window.mocapUI = this.mocapUI;

        this._bindMenus();
        this._bindToolbar();
        this._bindViewportControls();
        this._bindBottomDock();
        this._bindWorkspaceTabs();
        this._bindResizers();
        this._bindShortcuts();
        this._bindSceneStats();
        applyTranslations(document);

        try { this._createDefaultScene(); } catch (e) { console.error('[BlenderApp] Default scene error:', e); }
        try { this._startAutosave(); } catch (e) { console.warn('[BlenderApp] Autosave init error:', e); }

        await this.setWorkspace('motion');
        window.__STUDIO_INTERACTIVE_MS__ = telemetry.markInteractive({
          workspace: 'motion',
          template: initialTemplate?.id || null,
          deferredPanels: true,
        });

        this._handleCloudDeepLink().catch((err) => {
          console.warn('[BlenderApp] Cloud deep-link error:', err);
        });

        if (initialTemplate && this.mocapUI) {
          this.mocapUI.applyTemplate(initialTemplate.id).catch((err) => {
            telemetry.captureException(err, { subsystem: 'motion-template' });
          });
        }

        try {
          this.bridge = new StudioBridge();
          window.studioBridge = this.bridge;
        } catch (e) {
          console.warn('[BlenderApp] StudioBridge init error:', e);
        }
        console.log('[BlenderApp] Hunger Motion ready!');
        return;
      }

      // Full Studio Mode — Stage 1: Critical Interactive Core
      const [
        { Inspector },
        { EditMode },
        { TimelineEngine },
        { TimelineUI },
        { SimulationManager },
        { StudioExporter },
        { RigSystem },
        { MaterialShelf },
        { ScriptCodeEditor },
      ] = await coreModules;
      this._initCodeEditor(ScriptCodeEditor);

      try {
        if (this.sceneManager) {
          this.inspector = new Inspector('#inspector-container', this.sceneManager);
          window.inspector = this.inspector;
        }
        if (this.engine && this.sceneManager) {
          this.editMode = new EditMode(this.engine, { sceneManager: this.sceneManager });
          this.engine.setEditMode(this.editMode);
          window.editMode = this.editMode;
        }
        this.timelineEngine = new TimelineEngine({
          fps: 30,
          startFrame: 0,
          endFrame: 250,
          defaultInterpolation: 'smooth'
        });
        if (this.engine && this.sceneManager) {
          this.timelineEngine.bindEngine(this.engine, this.sceneManager);
        }
        window.timelineEngine = this.timelineEngine;

        const timelineContainer = document.getElementById('dock-timeline');
        if (timelineContainer) {
          this.timelineUI = new TimelineUI(timelineContainer, this.timelineEngine, this.sceneManager);
          window.timelineUI = this.timelineUI;
        }
        if (this.sceneManager) {
          this.simulationManager = new SimulationManager({
            sceneManager: this.sceneManager,
            engine: this.engine,
            timelineEngine: this.timelineEngine
          });
          this.simulationManager.groundEnabled = true;
          window.simulationManager = this.simulationManager;
        }
        if (this.engine) {
          this.exporter = new StudioExporter(this.engine);
          if (this.sceneManager) this.exporter.bindSceneManager(this.sceneManager);
          window.exporter = this.exporter;
          this.exporter.setupUniversalDragAndDrop(document.getElementById('viewport-canvas-host'));
          this.shareDialog = null;

          this.rigSystem = new RigSystem({
            scene: this.engine.scene,
            engine: this.engine,
            sceneManager: this.sceneManager,
            THREE,
          });
          window.rigSystem = this.rigSystem;

          const matContainer = document.getElementById('dock-materials');
          if (matContainer) {
            this.materialShelf = new MaterialShelf(matContainer, {
              materialStudio: this.materialStudio,
              sceneManager: this.sceneManager
            });
            window.materialShelf = this.materialShelf;
          }
        }
        if (this.engine && this.modalTransform) {
          this.modalTransform.bind(this.engine, this.sceneManager, this.editMode);
          window.modalTransformManager = this.modalTransform;
        }
      } catch (e) { console.error('[BlenderApp] Deferred core modules init error:', e); }

      // Bind core UI Elements & Events + Starter Scene + Autosave
      this._bindMenus();
      this._bindToolbar();
      this._bindViewportControls();
      this._bindBottomDock();
      this._bindWorkspaceTabs();
      this._bindResizers();
      this._bindShortcuts();
      this._bindSceneStats();

      applyTranslations(document);
      try {
        if (!defaultSceneCreated) this._createDefaultScene();
        syncViewportModeOptions(
          this.sceneManager?.getActiveObject?.(),
          this.sceneManager,
          this.rigSystem
        );
      } catch (e) { console.error('[BlenderApp] Default scene error:', e); }

      try {
        this._startAutosave();
      } catch (e) { console.warn('[BlenderApp] Autosave init error:', e); }

      // Mark interactive as soon as the core viewport & scene controls are live
      window.__STUDIO_INTERACTIVE_MS__ = telemetry.markInteractive({
        workspace: requestedWorkspace || 'layout',
        deferredPanels: true,
      });

      // Let the first 3D frame and queued input complete before loading secondary
      // editors/agents so network, shader compilation, and first-frame GPU submission
      // do not contend with background chunks. Any explicit workspace/tab activation
      // calls _ensureAdvancedSubsystems() directly without waiting.
      await this._waitFirstViewportFrame();
      await yieldToInput();
      await this._ensureAdvancedSubsystems();
      this._restoreAddons();
      if (this.projectSession && !this.sceneManager?.undoStack?.length && !this._timelineRevision) {
        this.projectSession.saved = this.projectSession.revision;
      }
    } catch (e) {
      this.notify(t('shell.failed'), 'error');
      console.error('[BlenderApp] Secondary chunk loading error:', e);
      telemetry.captureException(e, { subsystem: 'app.init', fatal: false });
    }

    // Check URL parameters for direct workspace or tab activation
    try {
      if (!this._workspaceRequest && requestedWorkspace && ['viewport', 'modeling', 'scripting', 'ai'].includes(requestedWorkspace)) {
        await this.setWorkspace(requestedWorkspace);
      }
    } catch (_) {}

    await yieldToInput();
    try {
      // Initialize CLI & MCP Bridge last so ws.readyState === 1 implies full Studio readiness
      this.bridge = new StudioBridge();
      window.studioBridge = this.bridge;
    } catch (e) {
      console.warn('[BlenderApp] StudioBridge init error:', e);
    }

    console.log('[BlenderApp] Hunger 3D Studio ready!');
  }

  _waitFirstViewportFrame() {
    if (document.hidden || !this.engine || (this.engine._rendererReady && this.engine.lastRenderMs > 0)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let off = null;
      const done = () => {
        if (settled) return;
        settled = true;
        document.removeEventListener('visibilitychange', onVisibility);
        if (off) { try { off(); } catch (_) {} off = null; }
        resolve();
      };
      // A background tab may never get a frame. Agent and Bridge must still start.
      const onVisibility = () => { if (document.hidden) done(); };
      document.addEventListener('visibilitychange', onVisibility);
      if (typeof this.engine.onAfterRender === 'function') {
        off = this.engine.onAfterRender(() => {
          if (this.engine?._rendererReady) done();
        });
      }
      this.engine.rendererReadyPromise?.then(() => {
        if (!this.engine?._rendererReady) done();
      }, done);
    });
  }

  /**
   * Idempotently lazy-loads Advanced 3D DCC subsystems (Inspector/Edit/Sculpt/Paint/UV/Graph/
   * Shader Nodes/Asset Browser/Physics/Cloud/AI Copilot/STEM/PathTrace/Agent) on demand.
   */
  _initCodeEditor(ScriptCodeEditor) {
    if (this.codeEditor) return;
    try {
      this.codeEditor = new ScriptCodeEditor('#dock-scripting', {
        studio: studio,
        defaultPresetIndex: 0
      });
      window.codeEditor = this.codeEditor;
    } catch (e) {
      console.error('[BlenderApp] CodeEditor init error:', e);
    }
  }

  async _ensureAdvancedSubsystems() {
    if (this._advancedLoaded) return true;
    if (this._advancedPromise) return this._advancedPromise;
    this._advancedPromise = (async () => {
      const [
        { Inspector },
        { EditMode },
        { SimulationManager },
        { SculptMode },
        { PaintModeManager },
        { MaterialShelf },
        { ScriptCodeEditor },
        { AICopilot },
        { PhysicsPanel },
        { PoseShelf },
        { GraphEditorUI },
        { UVEditorUI },
        { MocapUI },
        { AssetBrowserUI },
        { BlenderModelingSuite },
        { BlenderProTools },
        { WorkspaceAreaManager },
        { DockviewWorkspaceHost },
        { PathTraceRenderManager },
        { createAgent },
        { installAgentOrchestrator, createConfirmedDestructiveHandler },
      ] = await Promise.all([
        import('./ui/inspector.js'),
        import('./core/edit-mode.js'),
        import('./simulation/simulation-manager.js'),
        import('./core/sculpt-mode.js'),
        import('./core/paint-mode.js'),
        import('./ui/material-shelf.js'),
        import('./scripting/code-editor.js'),
        import('./ai/ai-copilot.js'),
        import('./ui/physics-panel.js'),
        import('./ui/pose-shelf.js'),
        import('./ui/graph-editor.js'),
        import('./ui/uv-editor.js'),
        import('./ui/mocap-ui.js'),
        import('./ui/asset-browser.js'),
        import('./ui/blender-modeling-suite.js'),
        import('./core/blender-pro-keymap.js'),
        import('./ui/workspace-areas.js'),
        import('./ui/dockview-workspace.js'),
        import('./render/pathtrace-render.js'),
        import('./agent/agent-api.js'),
        import('./ai/agent-orchestrator.js'),
      ]);
      // Mount Dockview FIRST while Inspector/CodeEditor/MaterialShelf/AICopilot are still empty shells
      // so initial grid creation stays lightweight and never spikes frame 19-20.
      try {
        if (!this.dockviewWorkspace && DockviewWorkspaceHost) {
          const savedLive = this.userPreferences?.getWorkspaceLayout?.() || null;
          const dv = new DockviewWorkspaceHost(this, {
            onPersist: (dockviewLayout) => {
              this.userPreferences?.setWorkspaceLayout?.({ dockviewLayout });
            },
          });
          dv.init({
            initialLayout: savedLive?.dockviewLayout || null,
            sidebarSide: this.userPreferences?.get?.('sidebarSide') || 'right',
            panelRatios: this.userPreferences?.get?.('panelRatios') || null,
            dockHidden: document.body.classList.contains('app-no-bottom-dock'),
          });
          this.dockviewWorkspace = dv;
          window.dockviewWorkspace = dv;
          this.userPreferences?.onChange?.((prefs) => {
            this.dockviewWorkspace?.setSidebarSide?.(prefs.sidebarSide);
          });
          onLangChange(() => {
            this.dockviewWorkspace?.refreshTitles?.();
          });
        }
      } catch (e) { console.error('[BlenderApp] DockviewWorkspaceHost init error:', e); }
      await yieldToInput();

      this._initCodeEditor(ScriptCodeEditor);
      try {
        if (!this.inspector && this.sceneManager) {
          this.inspector = new Inspector('#inspector-container', this.sceneManager);
          window.inspector = this.inspector;
        }
      } catch (e) { console.error('[BlenderApp] Inspector init error:', e); }
      await yieldToInput();

      try {
        if (!this.editMode && this.engine && this.sceneManager) {
          this.editMode = new EditMode(this.engine, { sceneManager: this.sceneManager });
          this.engine.setEditMode(this.editMode);
          window.editMode = this.editMode;
        }
        if (!this.sculptMode && this.engine && this.sceneManager) {
          this.sculptMode = new SculptMode(this.engine, { sceneManager: this.sceneManager });
          window.sculptMode = this.sculptMode;
        }
        if (!this.paintMode && this.engine && this.sceneManager) {
          this.paintMode = new PaintModeManager(this.engine, {
            sceneManager: this.sceneManager,
            dataBlockRegistry,
            blobStore,
          });
          window.paintMode = this.paintMode;
        }
        if (!this.simulationManager && this.sceneManager) {
          this.simulationManager = new SimulationManager({
            sceneManager: this.sceneManager,
            engine: this.engine,
            timelineEngine: this.timelineEngine
          });
          this.simulationManager.groundEnabled = true;
          window.simulationManager = this.simulationManager;
        }
        if (!this.materialShelf && this.engine) {
          const matContainer = document.getElementById('dock-materials');
          if (matContainer) {
            this.materialShelf = new MaterialShelf(matContainer, {
              materialStudio: this.materialStudio,
              sceneManager: this.sceneManager
            });
            window.materialShelf = this.materialShelf;
          }
        }
        if (this.engine && this.modalTransform && this.editMode) {
          this.modalTransform.bind(this.engine, this.sceneManager, this.editMode);
          window.modalTransformManager = this.modalTransform;
        }
      } catch (e) { console.error('[BlenderApp] Advanced core init error:', e); }
      await yieldToInput();

      this._handleCloudDeepLink().catch(err => console.error('[CloudPanel] Deep link failed:', err));

      try {
        if (!this.aiCopilot) {
          this.aiCopilot = new AICopilot({
            studio: studio,
            sceneManager: this.sceneManager,
            container: document.body
          });
          window.aiCopilot = this.aiCopilot;
        }
      } catch (e) { console.error('[BlenderApp] AICopilot init error:', e); }
      await yieldToInput();

      try {
        if (!this.physicsPanel && this.sceneManager && this.simulationManager) {
          this.physicsPanel = new PhysicsPanel('#dock-physics', {
            sceneManager: this.sceneManager,
            simulationManager: this.simulationManager,
            timelineEngine: this.timelineEngine
          });
          window.physicsPanel = this.physicsPanel;
        }
      } catch (e) { console.error('[BlenderApp] PhysicsPanel init error:', e); }

      try {
        if (!this.poseShelf) {
          const poseContainer = document.getElementById('dock-pose');
          if (poseContainer && this.rigSystem) {
            this.poseShelf = new PoseShelf(poseContainer, {
              rigSystem: this.rigSystem,
              sceneManager: this.sceneManager
            });
            window.poseShelf = this.poseShelf;
          }
        }
      } catch (e) { console.error('[BlenderApp] Secondary editors init error:', e); }
      await yieldToInput();

      try {
        if (!this.graphEditor) {
          this.graphEditor = new GraphEditorUI({
            timelineEngine: this.timelineEngine,
            sceneManager: this.sceneManager
          });
          window.graphEditor = this.graphEditor;
        }
        if (!this.uvEditor) {
          this.uvEditor = new UVEditorUI({ sceneManager: this.sceneManager });
          window.uvEditor = this.uvEditor;
        }
      } catch (e) { console.error('[BlenderApp] Graph/UV editors init error:', e); }
      await yieldToInput();

      try {
        if (!this.mocapUI) {
          this.mocapUI = new MocapUI(this);
          window.mocapUI = this.mocapUI;
        }
        if (!this.assetBrowser) {
          const abContainer = document.getElementById('dock-asset-browser');
          if (abContainer) {
            this.assetBrowser = new AssetBrowserUI(abContainer, {
              engine: this.engine,
              sceneManager: this.sceneManager,
              materialStudio: this.materialStudio,
              dataBlockRegistry,
              blobStore,
              studio,
            });
            window.assetBrowser = this.assetBrowser;
          }
        }
      } catch (e) { console.error('[BlenderApp] Mocap/Asset editors init error:', e); }
      await yieldToInput();

      try {
        if (!this.modelingSuite) {
          this.modelingSuite = new BlenderModelingSuite(this);
          window.modelingSuite = this.modelingSuite;
        }
      } catch (e) { console.error('[BlenderApp] BlenderModelingSuite init error:', e); }

      try {
        if (!this.blenderProTools) {
          const instance = new BlenderProTools(this);
          instance.init();
          this.blenderProTools = instance;
          window.blenderProTools = this.blenderProTools;
        }
      } catch (e) { console.error('[BlenderApp] BlenderProTools init error:', e); }
      await yieldToInput();

      try {
        if (!this.areaManager) {
          const instance = new WorkspaceAreaManager(this);
          instance.onLayoutPersist = (areaTree) => {
            this.userPreferences?.setWorkspaceLayout?.({ areaTree });
          };
          instance.init();
          this.areaManager = instance;
          this.engine?.attachAreaManager?.(this.areaManager);
          window.areaManager = this.areaManager;
          const saved = this.userPreferences?.getWorkspaceLayout?.()?.areaTree;
          if (saved) instance.restoreLayout(saved);
          if (document.body.classList.contains('workspace-motion')) instance.setMotionMode(true);
        }
      } catch (e) { console.error('[BlenderApp] WorkspaceAreaManager init error:', e); }
      await yieldToInput();

      try {
        if (!this.pathTraceRender) {
          this.pathTraceRender = new PathTraceRenderManager(this);
          window.pathTraceRender = this.pathTraceRender;
          this.pathTraceRender.bindUI();
        }
      } catch (e) { console.error('[BlenderApp] PathTraceRender init error:', e); }
      await yieldToInput();

      try {
        if (!window.agent && this.engine && this.sceneManager) window.agent = await createAgent(this);
        await yieldToInput();
        if (window.agent && this.commandRegistry) {
          await this._syncAgentToolsToRegistry(window.agent);
        }
        await yieldToInput();
        if (window.agent && this.aiCopilot) {
          await installAgentOrchestrator(this.aiCopilot, {
            agent: window.agent,
            commandRegistry: this.commandRegistry,
            maxSteps: 5,
            maxCatalogChars: 2600,
            compactCatalog: true,
            approve: ({ tool, args, signal }) => {
              const preview = Array.isArray(args) && args.length ? JSON.stringify(args).slice(0, 120) : '';
              return requestDecision(`AI Copilot · ${t('shell.destructive')} "${tool}" ${preview ? ` (${preview})` : ''}?`, { danger:true, signal });
            },
            onConfirmedDestructive: createConfirmedDestructiveHandler({
              sceneManager: this.sceneManager,
              studio,
              aiCopilot: this.aiCopilot,
              outliner: this.outliner,
            }),
            onEvent: (ev) => {
              if (ev?.type === 'tool' && this.aiCopilot?.isGenerating) {
                this.aiCopilot._updateThinkingStep?.(
                  `🔧 <b>Agent Tool (Bước ${ev.step})</b>: Đang gọi <code>${this.aiCopilot._escapeHTML(ev.call?.tool || '')}</code>...`,
                  Math.min(82, 25 + ev.step * 12)
                );
              }
            }
          });
        }
      } catch (e) { console.error('[BlenderApp] Agent initialization error:', e); }

      if (!this.sceneManager || !this.engine || !this.inspector || !this.editMode ||
          !this.codeEditor || !this.areaManager || !this.blenderProTools) {
        throw new Error('Workspace initialization incomplete');
      }
      if (this.dockviewWorkspace?.isActive && this.inspector && !this.inspector._isPanelVisible?.()) {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      this._advancedLoaded = true;
      return true;
    })().finally(() => { this._advancedPromise = null; });
    return this._advancedPromise;
  }

  // =========================================================================
  // DEFAULT STARTER SCENE
  // =========================================================================
  _createDefaultScene() {
    const defaultCube = studio.addCube({
      x: 0,
      y: 1.0,
      z: 0,
      width: 2.0,
      height: 2.0,
      depth: 2.0,
      name: 'Cube'
    });

    if (defaultCube) {
      defaultCube.userData.primitiveType = 'cube';
      defaultCube.userData.primitiveParams = { sizeX: 2.0, sizeY: 2.0, sizeZ: 2.0, segX: 1, segY: 1, segZ: 1, shadeSmooth: false };
      this.sceneManager.select(defaultCube);
    }

    if (this.cameraManager) {
      this.cameraManager.createCamera({
        name: 'Camera',
        position: { x: 7, y: 4.5, z: 8 },
        target: { x: 0, y: 1, z: 0 }
      });
      // Select the cube again so the default object stays active.
      if (defaultCube) this.sceneManager.select(defaultCube);
    }
    return defaultCube;
  }

  /** Non-blocking studio toast notification + console log fallback. */
  notify(message, type = 'info') {
    if (this.exporter?.showToast) {
      this.exporter.showToast(message, type);
    }
    if (this.codeEditor?.log) {
      const logKind = type === 'warning' ? 'warn' : type;
      this.codeEditor.log(logKind, message);
    }
  }

  /** Non-blocking accessible info modal replacing synchronous window.alert(). */
  _showInfoDialog(title, bodyText, { logoSrc = '' } = {}) {
    if (typeof document === 'undefined') return;
    let backdrop = document.getElementById('wbs-info-dialog-backdrop');
    if (backdrop) { hidePanel(backdrop); backdrop.remove(); }
    backdrop = document.createElement('div');
    backdrop.id = 'wbs-info-dialog-backdrop';
    const card = document.createElement('div');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    const heading = document.createElement('div');
    heading.style.cssText = 'display:flex;align-items:center;gap:10px;font-weight:600;font-size:15px;margin-bottom:10px;';
    if (logoSrc) {
      const img = document.createElement('img');
      img.src = logoSrc;
      img.alt = 'Hunger';
      img.width = 32;
      img.height = 32;
      img.style.cssText = 'border-radius:7px;object-fit:cover;display:block;flex-shrink:0;';
      heading.appendChild(img);
    }
    const titleSpan = document.createElement('span');
    titleSpan.textContent = title;
    heading.appendChild(titleSpan);
    const pre = document.createElement('pre');
    pre.textContent = bodyText;
    const footer = document.createElement('div');
    footer.style.cssText = 'display:flex;justify-content:flex-end;';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = t('shell.close', 'Close');
    titleSpan.id = 'studio-info-title';
    card.setAttribute('aria-labelledby', titleSpan.id);
    const close = () => { hidePanel(backdrop); backdrop.remove(); };
    closeBtn.addEventListener('click', close);
    backdrop.addEventListener('click', (ev) => { if (ev.target === backdrop) close(); });
    backdrop.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(); }
    });
    footer.appendChild(closeBtn);
    card.append(heading, pre, footer);
    backdrop.appendChild(card);
    showPanel(backdrop, close);
    closeBtn.focus();
  }

  // =========================================================================
  // TOP MENU BAR
  // =========================================================================
  async _handleCloudDeepLink() {
    if (!this.cloud || this._cloudDeepLinkHandled) return;
    const params = new URLSearchParams(window.location.search);
    const paid = params.get('cloud') === 'paid';
    const paymentCode = params.get('code') || '';
    const oauthError = params.get('error_description') || params.get('error') || '';
    const hash = window.location.hash || '';
    const hasHashAuth = /access_token=|error_description=/.test(hash);
    if (!paid && !oauthError && !hasHashAuth) return;

    this._cloudDeepLinkHandled = true;
    const panel = await this._ensureCloudPanel();
    let notice = '';
    let noticeTone = '';
    let recoveryMode = false;

    if (oauthError && !/access_token=/.test(hash)) {
      notice = `Cloud sign-in failed: ${String(oauthError).replace(/\+/g, ' ')}`;
      noticeTone = 'err';
      const url = new URL(window.location.href);
      url.searchParams.delete('error');
      url.searchParams.delete('error_code');
      url.searchParams.delete('error_description');
      try {
        history.replaceState(null, '', url.pathname + url.search + url.hash);
      } catch (_) {}
      panel?.open('account');
    }

    if (hasHashAuth) {
      try {
        await this.cloud.status();
        const session = await this.cloud.handleAuthHash(hash);
        if (session) {
          await this.cloud.syncCookieSession?.();
          recoveryMode = session.authType === 'recovery';
          telemetry.track('auth_signed_in', { method: session.authType || 'redirect' });
          notice = recoveryMode
            ? 'Recovery link verified. Set your new password below.'
            : `Signed in to Cloud: ${session.user?.email || session.user?.id || ''}`.trim();
          noticeTone = 'ok';
        }
      } catch (error) {
        notice = `Cloud sign-in failed: ${error.message || error}`;
        noticeTone = 'err';
      }
      panel?.open('account', { recoveryMode });
    }

    if (paid) {
      const url = new URL(window.location.href);
      url.searchParams.delete('cloud');
      url.searchParams.delete('code');
      try {
        history.replaceState(null, '', url.pathname + url.search + url.hash);
      } catch (_) {}
      telemetry.track('payment_return_redirect', { hasCode: Boolean(paymentCode) });
      panel?.open('credits', { paymentCode });
    }

    if (notice) panel?.notice(notice, noticeTone);
  }

  async ensureShaderEditor() {
    if (this.shaderEditor) {
      this.shaderEditor.syncFromSelection();
      return this.shaderEditor;
    }
    const { ShaderNodeEditorUI } = await import('./ui/shader-node-editor.js');
    // An area may have been mounted or restored while the chunk was loading.
    if (!this.shaderEditor) {
      const host = document.querySelector('[data-mounted-editor="shader-editor"]')
        || document.getElementById('dock-shader-editor');
      if (!host) throw new Error('Shader editor container missing');
      this.shaderEditor = new ShaderNodeEditorUI(host, {
        sceneManager: this.sceneManager, engine: this.engine,
      });
      window.shaderEditor = this.shaderEditor;
    }
    return this.shaderEditor;
  }

  async _ensureCloudPanel() {
    if (this.cloudPanel) return this.cloudPanel;
    if (!this._cloudPanelPromise) {
      this._cloudPanelPromise = import('./ui/cloud-panel.js')
        .then(async ({ CloudPanel }) => {
          await preparePanel('cloud');
          if (!this.cloudPanel) {
            this.cloudPanel = new CloudPanel(this);
            window.cloudPanel = this.cloudPanel;
          }
          return this.cloudPanel;
        })
        .catch((err) => {
          this._cloudPanelPromise = null;
          throw err;
        });
    }
    return this._cloudPanelPromise;
  }

  async _ensureFeedbackDialog() {
    if (this.feedbackDialog) return this.feedbackDialog;
    if (!this._feedbackDialogPromise) {
      this._feedbackDialogPromise = import('./ui/feedback-dialog.js')
        .then(async ({ FeedbackDialog }) => {
          await preparePanel('feedback');
          if (!this.feedbackDialog) {
            this.feedbackDialog = new FeedbackDialog(this);
            window.feedbackDialog = this.feedbackDialog;
          }
          return this.feedbackDialog;
        })
        .catch((err) => {
          this._feedbackDialogPromise = null;
          throw err;
        });
    }
    return this._feedbackDialogPromise;
  }

  async _ensureShareDialog() {
    if (!this.shareDialog) {
      const { ShareDialog } = await import('./ui/share-dialog.js');
      await preparePanel('share');
      this.shareDialog ??= new ShareDialog(this);
      window.shareDialog = this.shareDialog;
    }
    return this.shareDialog;
  }

  async _ensurePreferencesDialog() {
    if (this.preferencesDialog) return this.preferencesDialog;
    if (!this._preferencesDialogPromise) {
      this._preferencesDialogPromise = import('./ui/preferences-dialog.js')
        .then(({ PreferencesDialog }) => {
          if (!this.preferencesDialog) {
            this.preferencesDialog = new PreferencesDialog({
              userPreferences: this.userPreferences,
              keymapTools: this.blenderProTools,
              app: this,
              i18n: { t, getLang, setLang },
            });
            window.preferencesDialog = this.preferencesDialog;
          }
          return this.preferencesDialog;
        })
        .catch((err) => {
          this._preferencesDialogPromise = null;
          throw err;
        });
    }
    return this._preferencesDialogPromise;
  }

  _buildPaletteCommands() {
    const fmt = (combo) => formatKeyComboForPlatform(combo);
    return [
      { id: 'cmd.newProject', labelEn: 'New Project', labelVi: 'Tạo dự án mới', category: 'File', shortcut: fmt(this.userPreferences?.getEffectiveKeybinding?.('newProject') || ''), run: () => this.startNewProject() },
      { id: 'cmd.openProject', labelEn: 'Open Project (.blend.json / .wbs)', labelVi: 'Mở dự án (.blend.json / .wbs)', category: 'File', shortcut: fmt(this.userPreferences?.getEffectiveKeybinding?.('openProject') || 'Ctrl+O'), run: () => this.openProjectFilePicker() },
      { id: 'cmd.addons', labelEn: 'Manage Add-ons', labelVi: 'Quản lý tiện ích', category: 'Studio', run: () => this.openPreferences('addons') },
      { id: 'cmd.preferences', labelEn: 'Open Preferences & Habits', labelVi: 'Mở Cài đặt & Thói quen cá nhân', category: 'Studio', shortcut: fmt('Ctrl+,'), run: () => this.openPreferences('appearance') },
      { id: 'cmd.undoHistory', labelEn: 'Open Undo History', labelVi: 'Mở Lịch sử Hoàn tác (Undo History)', category: 'Studio', shortcut: fmt('Ctrl+Alt+Z'), run: () => this.openHistoryPanel() },
      { id: 'cmd.focus', labelEn: 'Focus Selected Object', labelVi: 'Canh khung vật thể đang chọn', category: 'Viewport', shortcut: 'F', run: () => this.engine?.focusSelection?.() },
      { id: 'cmd.addCube', labelEn: 'Add Mesh: Cube', labelVi: 'Thêm khối: Lập phương (Cube)', category: 'Add', run: () => studio.addCube({ y: 1 }) },
      { id: 'cmd.addSphere', labelEn: 'Add Mesh: UV Sphere', labelVi: 'Thêm khối: Hình cầu (Sphere)', category: 'Add', run: () => studio.addSphere({ y: 1 }) },
      { id: 'cmd.addCylinder', labelEn: 'Add Mesh: Cylinder', labelVi: 'Thêm khối: Hình trụ (Cylinder)', category: 'Add', run: () => studio.addCylinder({ y: 1 }) },
      { id: 'cmd.swapSidebar', labelEn: 'Swap Sidebar Left / Right', labelVi: 'Đảo vị trí Sidebar Trái / Phải', category: 'Layout', run: () => {
        const cur = this.userPreferences.get('sidebarSide') || 'right';
        this.userPreferences.update({ sidebarSide: cur === 'left' ? 'right' : 'left' });
      } },
      { id: 'cmd.outliner', labelEn: 'Open Outliner', labelVi: 'Mở cây cảnh', category: 'Layout', run: () => this._openSidebar('outliner') },
      { id: 'cmd.inspector', labelEn: 'Open Inspector', labelVi: 'Mở thuộc tính', category: 'Layout', run: () => this._openSidebar('inspector') },
      { id: 'cmd.toggleSidebar', labelEn: 'Toggle N-Panel Sidebar', labelVi: 'Ẩn / Hiện bảng Sidebar', category: 'Layout', shortcut: 'N', run: () => this.modelingSuite?.toggleNPanel?.() },
      { id: 'cmd.toggleDock', labelEn: 'Toggle Bottom Dock', labelVi: 'Ẩn / Hiện thanh Dock dưới', category: 'Layout', shortcut: 'Ctrl+\\', run: () => this.blenderProTools?.toggleBottomDock?.() },
      { id: 'cmd.toggleInspectorMode', labelEn: 'Toggle Inspector Simple / Pro', labelVi: 'Chuyển Inspector Cơ bản / Chuyên sâu', category: 'Inspector', run: () => {
        const cur = this.userPreferences.get('inspectorMode') || 'pro';
        this.userPreferences.update({ inspectorMode: cur === 'simple' ? 'pro' : 'simple' });
      } },
      { id: 'cmd.themeGraphite', labelEn: 'Theme: Studio Graphite', labelVi: 'Giao diện: Studio Graphite', category: 'Theme', run: () => this.userPreferences.update({ theme: 'studio-graphite' }) },
      { id: 'cmd.themeBlender', labelEn: 'Theme: Blender Classic', labelVi: 'Giao diện: Blender Classic', category: 'Theme', run: () => this.userPreferences.update({ theme: 'blender-classic' }) },
      { id: 'cmd.themeObsidian', labelEn: 'Theme: High-Contrast Obsidian', labelVi: 'Giao diện: Obsidian Tương phản cao', category: 'Theme', run: () => this.userPreferences.update({ theme: 'obsidian-high-contrast' }) },
      { id: 'cmd.themeDaylight', labelEn: 'Theme: Daylight Studio (Light)', labelVi: 'Giao diện: Daylight Sáng', category: 'Theme', run: () => this.userPreferences.update({ theme: 'daylight-studio' }) },
      { id: 'cmd.navBlender', labelEn: 'Keymap: Blender Pro', labelVi: 'Điều hướng: Blender Pro', category: 'Keymap', run: () => this.userPreferences.update({ navigationPreset: 'blender-pro' }) },
      { id: 'cmd.navIndustry', labelEn: 'Keymap: Industry Standard (Maya/Unity)', labelVi: 'Điều hướng: Chuẩn Maya / Unity (Alt+Chuột)', category: 'Keymap', run: () => this.userPreferences.update({ navigationPreset: 'industry-standard' }) },
      { id: 'cmd.navTrackpad', labelEn: 'Keymap: Laptop Trackpad', labelVi: 'Điều hướng: Trackpad Laptop', category: 'Keymap', run: () => this.userPreferences.update({ navigationPreset: 'laptop-trackpad' }) },
      { id: 'cmd.navCreator', labelEn: 'Keymap: Creator / Web Orbit', labelVi: 'Điều hướng: Chuột trái xoay (Web)', category: 'Keymap', run: () => this.userPreferences.update({ navigationPreset: 'creator-simple' }) },
      { id: 'cmd.shadeSolid', labelEn: 'Shading: Solid', labelVi: 'Hiển thị: Solid', category: 'Shading', run: () => this.setShadingMode('solid') },
      { id: 'cmd.shadeWire', labelEn: 'Shading: Wireframe', labelVi: 'Hiển thị: Khung dây (Wireframe)', category: 'Shading', run: () => this.setShadingMode('wireframe') },
      { id: 'cmd.shadeMaterial', labelEn: 'Shading: Material Preview', labelVi: 'Hiển thị: Xem vật liệu PBR', category: 'Shading', run: () => this.setShadingMode('material') },
      { id: 'cmd.shadeRendered', labelEn: 'Shading: Rendered', labelVi: 'Hiển thị: Kết xuất ánh sáng thật', category: 'Shading', run: () => this.setShadingMode('rendered') },
      { id: 'cmd.noShader', labelEn: 'Shading: Toggle Solid Clay (No Shader)', labelVi: 'Hiển thị: Bật/Tắt Shader (Solid Clay nhẹ)', category: 'Shading', run: () => this.toggleNoShaderMode() },
      { id: 'cmd.exportGlb', labelEn: 'Export Scene as GLB', labelVi: 'Xuất cảnh thành tệp .GLB', category: 'Export', run: () => this.exporter?.exportGLTF?.(null, { binary: true }) },
      { id: 'cad.import_step', labelEn: 'CAD: Import STEP / BREP / IGES', labelVi: 'CAD: Nhập STEP / BREP / IGES', category: 'CAD', run: (input, options) => {
        if (input instanceof Blob || typeof input === 'string' || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
          return this.exporter.importCAD(input, options);
        }
        if (typeof document === 'undefined') return null;
        return new Promise((resolve) => {
          const picker = document.createElement('input');
          picker.type = 'file';
          picker.accept = '.step,.stp,.brep,.igs,.iges';
          picker.oncancel = () => resolve(null);
          picker.onchange = () => resolve(picker.files?.[0] ? this.exporter.importCAD(picker.files[0]) : null);
          picker.click();
        });
      } },
      { id: 'cad.export_step', labelEn: 'CAD: Export Selected B-Rep as STEP', labelVi: 'CAD: Xuất B-Rep thành tệp .STEP', category: 'CAD', run: (t, o) => this.commandRegistry.runExporter('step', t === this || !t ? this.sceneManager?.getActiveObject?.() : t, o) },
      { id: 'cmd.mocapExportGlb', labelEn: 'Mocap: Export Animated GLB', labelVi: 'Mocap: Xuất nhân vật động (.GLB)', category: 'Mocap', run: () => (this.mocapUI ? this.mocapUI.exportAnimatedGLB() : this.exporter?.exportGLTF?.(this.sceneManager?.getActiveObject?.() || null, { binary: true })) },
      { id: 'cmd.mocapExportBvh', labelEn: 'Mocap: Export BVH Skeleton', labelVi: 'Mocap: Xuất xương BVH (.bvh)', category: 'Mocap', run: () => this.commandRegistry.runExporter('bvh', this.sceneManager?.getActiveObject?.() || null) },
      { id: 'cmd.mocapResetPose', labelEn: 'Mocap: Reset Character Bind Pose', labelVi: 'Mocap: Khôi phục dáng gốc nhân vật', category: 'Mocap', run: () => {
        const target = this.mocapUI?.retargeter?.character || this.sceneManager?.getActiveObject?.() || null;
        return this.mocapUI?.retargeter?.restoreBindPose?.(target) ?? false;
      } },
      { id: 'cmd.saveWorkspace', labelEn: 'Save Current Layout as Custom Workspace', labelVi: 'Lưu bố cục hiện tại thành Workspace riêng', category: 'Workspace', run: () => this._promptSaveCustomWorkspace() },
      { id: 'cmd.toggleLang', labelEn: 'Switch Language (EN / VI)', labelVi: 'Chuyển ngôn ngữ (Anh / Việt)', category: 'Studio', run: () => toggleLang() },
    ];
  }

  _registerCoreRegistryEntries() {
    if (!this.commandRegistry) return;
    for (const cmd of this._buildPaletteCommands()) {
      this.commandRegistry.registerCommand(cmd, { replace: true });
    }
    const dockPanels = [
      ['scripting', 'dock-scripting', 'Scripting Console (DSL)'],
      ['materials', 'dock-materials', 'PBR Material Shelf'],
      ['pose', 'dock-pose', 'Pose & Rigging'],
      ['timeline', 'dock-timeline', 'Timeline'],
      ['physics', 'dock-physics', 'Physics'],
      ['graph-editor', 'dock-graph-editor', 'Graph Editor (F-Curve)'],
      ['uv-editor', 'dock-uv-editor', 'UV Editor'],
      ['mocap', 'dock-mocap', 'AI Mocap'],
      ['shader-editor', 'dock-shader-editor', 'Shader Nodes'],
      ['asset-browser', 'dock-asset-browser', 'Asset Library'],
    ];
    for (const [id, pane, label] of dockPanels) {
      this.commandRegistry.registerPanel({
        id,
        pane,
        label,
        kind: 'dock',
        open: () => {
          const tab = document.querySelector(`.dock-tab[data-pane="${pane}"]`);
          tab?.click?.();
          return Boolean(tab);
        },
      }, { replace: true });
    }
    registerCoreExporters(this.commandRegistry, {
      getExporter: () => this.exporter,
      getSceneManager: () => this.sceneManager,
      getTimelineEngine: () => this.timelineEngine,
      getMocapUI: () => this.mocapUI,
    });
  }

  async _syncAgentToolsToRegistry(agent) {
    return syncAgentToolsToRegistry({
      commandRegistry: this.commandRegistry,
      sceneManager: this.sceneManager || null,
      agent,
    });
  }

  async _ensureCommandPalette() {
    if (this.commandPalette) return this.commandPalette;
    if (!this._commandPalettePromise) {
      this._commandPalettePromise = import('./ui/command-palette.js')
        .then(({ CommandPaletteUI }) => {
          if (!this.commandPalette) {
            this.commandPalette = new CommandPaletteUI({
              userPreferences: this.userPreferences,
              app: this,
              commandRegistry: this.commandRegistry,
            });
            if (!this.commandRegistry) {
              this.commandPalette.registerCommands(this._buildPaletteCommands());
            }
            this.commandPalette.installContextPinning(document);
            window.commandPalette = this.commandPalette;
          }
          return this.commandPalette;
        })
        .catch((err) => {
          this._commandPalettePromise = null;
          throw err;
        });
    }
    return this._commandPalettePromise;
  }

  async _ensureHistoryPanel() {
    if (this.historyPanel) return this.historyPanel;
    if (!this._historyPanelPromise) {
      this._historyPanelPromise = import('./ui/history-panel.js')
        .then(async ({ HistoryPanelUI }) => {
          await preparePanel('history');
          if (!this.historyPanel) {
            this.historyPanel = new HistoryPanelUI({
              historyBus: this.historyBus,
              sceneManager: this.sceneManager,
              app: this,
            });
            window.historyPanel = this.historyPanel;
          }
          return this.historyPanel;
        })
        .catch((err) => {
          this._historyPanelPromise = null;
          throw err;
        });
    }
    return this._historyPanelPromise;
  }

  async openHistoryPanel() {
    const panel = await this._ensureHistoryPanel();
    panel.open();
  }

  _restoreAddons() {
    const params = new URLSearchParams(location.search);
    if (params.get('addons')==='off' || params.get('safemode')==='1') return;
    try { if (localStorage.getItem('hunger_addons_enabled_v1')!=='1') return; }
    catch { return; }
    const restore = () => {
      if (this.currentWorkspace==='motion') return;
      this.getAddonManager().then(manager=>manager.hydrate()).catch(err=>this.notify(err.message,'error'));
    };
    if (window.requestIdleCallback) window.requestIdleCallback(restore,{timeout:3000});
    else setTimeout(restore,0);
  }

  getAddonManager() {
    return this._addonManager ??= Promise.all([import('./addons/addon-manager.js'),preparePanel('addons')])
      .then(([m])=>m.createAddonManager(this)).catch(err=>{this._addonManager=null;throw err});
  }

  async openPreferences(tab = 'appearance') {
    const dlg = await this._ensurePreferencesDialog();
    return dlg.open(tab);
  }

  async openCommandPalette() {
    const cp = await this._ensureCommandPalette();
    return cp.openPalette();
  }

  async openQuickFavorites() {
    const cp = await this._ensureCommandPalette();
    return cp.openQuickFavorites();
  }

  async _ensureVideoRenderManager() {
    if (!this.videoRenderManager) {
      const { VideoRenderManager } = await import('./ui/video-render-dialog.js');
      await preparePanel('video');
      this.videoRenderManager ??= new VideoRenderManager(this);
      window.videoRenderManager = this.videoRenderManager;
    }
    return this.videoRenderManager;
  }

  async openRenderAnimationDialog(overrides = null) {
    const mgr = await this._ensureVideoRenderManager();
    return mgr.openDialog(overrides);
  }

  async _warmGeometry() {
    if (this._geometryWarmPromise) return this._geometryWarmPromise;
    this._geometryWarmPromise = (async () => {
      for (const load of [
        () => import('./core/geometry/manifold-adapter.js').then(m => m.initManifold()),
        () => import('./core/geometry/opensubdiv-adapter.js').then(m => m.initOpenSubdiv()),
        () => import('./core/geometry/meshopt-adapter.js').then(m => m.initMeshopt()),
        () => import('./core/geometry/xatlas-adapter.js').then(m => m.initXatlas()),
      ]) {
        if (globalThis.requestIdleCallback) await new Promise(resolve => requestIdleCallback(resolve, { timeout: 250 }));
        else await yieldToInput();
        try { await load(); } catch (err) { console.warn('Geometry warmup skipped', err); }
      }
    })();
    return this._geometryWarmPromise;
  }

  _saveProject(packaged = false) {
    return this.projectSession.save(() => packaged
      ? this.exporter.exportProjectPackage()
      : this.exporter.exportProjectJSON()
    ).then(saved => {
      if (saved && this.cloudPanel?.currentProjectId && this.projectSession.dirty) {
        this.notify(getLang() === 'vi' ? 'Đã tải bản cục bộ. Thay đổi chưa lưu lên Cloud.' :
          'Local copy downloaded. Changes are still unsaved in Cloud.', 'warning');
      }
      return saved;
    }).catch(err => this._showInfoDialog(getLang() === 'vi' ? 'Không thể lưu dự án' : 'Cannot save project', err.message));
  }

  _bindMenus() {
    const header = document.querySelector('.blender-header');
    if (header && typeof ResizeObserver !== 'undefined') {
      // --b-header-actual-height is only referenced under @media (max-width: 900px);
      // avoid writing a :root CSS variable on desktop Frame #1 (invalidates 500+ elements).
      const mobileMq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 860px)') : null;
      let lastHeaderHeight = '';
      let headerRafId = 0;
      const syncHeaderHeight = (rawHeight) => {
        if (mobileMq && !mobileMq.matches) return;
        const next = Math.round(rawHeight ?? header.offsetHeight) + 'px';
        if (next === lastHeaderHeight) return;
        lastHeaderHeight = next;
        document.documentElement.style.setProperty('--b-header-actual-height', next);
      };
      new ResizeObserver(([entry]) => {
        const h = entry.borderBoxSize?.[0]?.blockSize ?? header.offsetHeight;
        if (headerRafId) return;
        headerRafId = requestAnimationFrame(() => {
          headerRafId = 0;
          syncHeaderHeight(h);
        });
      }).observe(header);
      mobileMq?.addEventListener?.('change', () => {
        if (mobileMq.matches) syncHeaderHeight(header.offsetHeight);
      });
    }
    // Menu Dropdown toggle
    document.querySelectorAll('.menu-item').forEach(item => {
      const btn = item.querySelector('.menu-btn');
      const toggle = () => {
        const open = document.querySelector('.menu-item.open');
        open?.classList.remove('open');
        if (open !== item) item.classList.add('open');
      };
      // Desktop menus open on press. Touch, keyboard and programmatic
      // activation still use click, so scrolling over a button is safe.
      bindMenuKeys(item,btn,toggle);
      let pressed = false;
      btn.addEventListener('pointerdown', e => {
        pressed = e.pointerType === 'mouse' && e.button === 0 && !e.ctrlKey;
        if (pressed) toggle();
      });
      btn.addEventListener('pointercancel', () => {
        if (pressed) item.classList.remove('open');
        pressed = false;
      });
      btn.addEventListener('click', e => {
        e.stopPropagation();
        if (!pressed || !e.detail) toggle();
        pressed = false;
      });
    });

    // Dismiss open top menus on capture-phase pointerdown outside the menu so the click
    // never passes through to the 3D canvas and accidentally deselects the active object.
    document.addEventListener('pointerdown', (e) => {
      const openMenus = document.querySelectorAll('.menu-item.open');
      if (!openMenus.length) return;
      if (e.target.closest('.menu-item')) return;
      openMenus.forEach((m) => m.classList.remove('open'));
      if (e.target.closest('#viewport-canvas-host')) {
        e.stopPropagation();
        e.preventDefault();
      }
    }, { capture: true });

    document.addEventListener('click', (e) => {
      // Clicking a submenu parent (Import/Export) must keep the menu open so
      // the flyout stays reachable; leaf items still close it via this handler.
      if (e.target.closest('.dropdown-submenu > .dropdown-item')) return;
      document.querySelectorAll('.menu-item').forEach(m => m.classList.remove('open'));
    });

    // Toolbar/header/panel clicks must not swallow viewport shortcuts: keyboard focus
    // returns to the viewport canvas, as in Blender. Capture + microtask handles
    // sidebar/outliner buttons that call stopPropagation() in their click handlers.
    const returnFocusToCanvas = (clickedCtrl = null) => {
      if (hasModalOverlay() || isTextEntryTarget(document.activeElement)) return;
      if (clickedCtrl && typeof clickedCtrl.blur === 'function') {
        clickedCtrl.blur();
      }
      const activeEl = document.activeElement;
      if (activeEl && activeEl.matches?.('button, a, summary, [role="button"]')) {
        activeEl.blur();
      }
      document.querySelector('#viewport-canvas-host canvas')?.focus({ preventScroll: true });
    };

    document.addEventListener('click', (e) => {
      const zone = e.target.closest('.blender-toolbar, .viewport-header, .dock-tab');
      if (!zone || e.target.closest('input, select, textarea, [contenteditable], .cm-editor, .CodeMirror')) return;
      if (e.detail === 0 && e.target.closest('.paint-mode-selector-group')) return;
      returnFocusToCanvas();
    });

    document.addEventListener('click', (e) => {
      if (e.detail <= 0) return;
      if (e.target.closest('input, select, textarea, [contenteditable], .cm-editor, .CodeMirror')) return;
      if (e.target.closest(MODAL_SELECTOR + ', .modal-backdrop, dialog, [role="dialog"]')) return;
      const inPanel = e.target.closest('.blender-header, .blender-sidebar, #sidebar-right, .outliner-panel, .inspector-panel, #outliner-container, #inspector-container, .dock-body, .blender-dock, #outliner-tree, .dv-tabs-and-actions-container, .dv-studio-header-actions');
      if (!inPanel) return;
      const ctrl = e.target.closest('button, a, summary, [role="button"]');
      if (!ctrl || ctrl.matches('.menu-btn, .top-menu-btn, [aria-haspopup], #btn-open-preferences, #btn-cmd-palette')) return;
      queueMicrotask(() => returnFocusToCanvas(ctrl));
    }, { capture: true });

    // File Actions (shared helpers reused by File menu, Ctrl+O shortcut & Command Palette)
    this.startNewProject = async () => {
      if (await this.projectSession.openOptions().beforeReplace()) {
        studio.clearScene();
        this.environmentStudio?.enableSky(false);
        const cube = this._createDefaultScene();
        this.engine.frameNewProject(cube);
        this.projectSession.replaced();
      }
    };
    this.openProjectFilePicker = () => {
      const input = document.getElementById('file-input-project');
      input?.click();
    };
    document.getElementById('btn-file-new')?.addEventListener('click', () => this.startNewProject());

    const fileInput = document.getElementById('file-input-project');
    document.getElementById('btn-file-open')?.addEventListener('click', () => this.openProjectFilePicker());

    fileInput?.addEventListener('change', async (e) => {
      const file = e.target.files[0];
      fileInput.value = '';
      if (!file) return;
      try {
        await this.exporter.importProjectJSON(file, this.projectSession.openOptions());
      } catch (err) {
        this._showInfoDialog(getLang() === 'vi' ? 'Không thể mở dự án' : 'Cannot open project', err.message);
      }
    });

    document.getElementById('btn-file-save')?.addEventListener('click', () => {
      this._saveProject();
    });

    document.getElementById('btn-file-save-wbs')?.addEventListener('click', () => {
      this._saveProject(true);
    });

    document.getElementById('btn-file-share')?.addEventListener('click', async () => {
      try {
        const dialog = await this._ensureShareDialog();
        dialog.open();
      } catch (err) {
        this.notify(t('shell.failed') + ' · ' + err.message, 'error');
      }
    });

    document.getElementById('btn-file-cloud')?.addEventListener('click', async () => {
      try {
        const panel = await this._ensureCloudPanel();
        panel.open('account');
      } catch (err) {
        this.notify(t('shell.failed') + ' · ' + err.message, 'error');
      }
    });

    document.getElementById('btn-file-publish')?.addEventListener('click', async () => {
      try {
        const panel = await this._ensureCloudPanel();
        panel.open('community');
      } catch (err) {
        this.notify(t('shell.failed') + ' · ' + err.message, 'error');
      }
    });

    // Universal Blender Import Listeners
    const setupImportInput = (btnId, inputId, importMethod) => {
      const btn = document.getElementById(btnId);
      const input = document.getElementById(inputId);
      if (!btn || !input) return;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        input.click();
      });
      input.addEventListener('change', async (e) => {
        const files = e.target.files;
        if (files && files.length > 0) {
          try {
            if (files.length > 1 || files[0].name.toLowerCase().endsWith('.zip')) {
              await this.exporter.importBundle(files);
            } else {
              await importMethod(files[0]);
            }
          } catch (err) {
            if (err?.name !== 'AbortError') this.notify(err?.message || String(err), 'error');
          }
        }
        input.value = '';
      });
    };

    setupImportInput('btn-import-bundle', 'file-input-bundle', (file) => this.exporter.importBundle(file));
    setupImportInput('btn-import-gltf', 'file-input-gltf', (file) => this.exporter.importGLTF(file));
    setupImportInput('btn-import-fbx', 'file-input-fbx', (file) => this.exporter.importFBX(file));
    setupImportInput('btn-import-obj', 'file-input-obj', (file) => this.exporter.importOBJ(file));
    setupImportInput('btn-import-3ds', 'file-input-3ds', (file) => this.exporter.import3DS(file));
    setupImportInput('btn-import-usd', 'file-input-usd', (file) => this.exporter.importUSD(file));
    setupImportInput('btn-import-vox', 'file-input-vox', (file) => this.exporter.importVOX(file));
    setupImportInput('btn-import-cad', 'file-input-cad', (file) => this.exporter.importUniversal(file));
    setupImportInput('btn-import-stl', 'file-input-stl', (file) => this.exporter.importSTL(file));
    setupImportInput('btn-import-ply', 'file-input-ply', (file) => this.exporter.importPLY(file));
    setupImportInput('btn-import-dae', 'file-input-dae', (file) => this.exporter.importDAE(file));
    setupImportInput('btn-import-blend', 'file-input-blend', (file) => this.exporter.importBlend(file));

    // Universal Blender Export Listeners
    const bindExport = (format, run) => {
      const button = document.getElementById('btn-export-' + format);
      button?.addEventListener('click', async e => {
        e.stopPropagation();
        if (button.getAttribute('aria-busy') === 'true') return;
        button.setAttribute('aria-busy', 'true');
        try {
          await run();
        } catch (err) {
          if (err.name !== 'AbortError') this.notify(err.message || String(err), 'error');
        } finally {
          button.removeAttribute('aria-busy');
        }
      });
    };
    bindExport('glb', () => this.exporter.exportGLTF(null, { binary:true, quiet:true }));
    bindExport('gltf', () => this.exporter.exportGLTF(null, { binary:false, quiet:true }));
    bindExport('fbx', async () => {
      const { offerFbxExport } = await import('./ui/fbx-dialog.js');
      await offerFbxExport(this.exporter);
    });
    bindExport('usdz', () => this.exporter.exportUSDZ());
    bindExport('step', () => {
      const selected = this.sceneManager.getSelectedObjects();
      if (selected.length !== 1) throw new Error(getLang() === 'vi'
        ? 'Chọn một chi tiết hoặc nhóm CAD để xuất STEP.'
        : 'Select one CAD part or assembly to export STEP.');
      return this.commandRegistry.runExporter('step', selected[0]);
    });
    bindExport('3mf', async () => {
      const { openPrintDialog } = await import('./ui/print-dialog.js');
      return openPrintDialog(this);
    });
    bindExport('gamepack', () => this.exporter.exportGamePackGLB());
    bindExport('obj', () => this.exporter.exportOBJ());
    bindExport('stl', async () => {
      const { openPrintDialog } = await import('./ui/print-dialog.js');
      return openPrintDialog(this, 'stl');
    });
    bindExport('ply', () => this.exporter.exportPLY());

    document.getElementById('btn-export-glb-options')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        if (!this.exportOptionsDialog) {
          const { ExportOptionsDialog } = await import('./ui/export-dialog.js');
          await preparePanel('export');
          this.exportOptionsDialog ??= new ExportOptionsDialog(this);
        }
        this.exportOptionsDialog.open();
      } catch (err) {
        this.notify(t('shell.failed') + ' · ' + err.message, 'error');
      }
    });

    const capturePng = async (options = {}) => {
      let bitmap;
      try {
        const result = await this.exporter.captureRenderPNG({ scale: 2, ...options });
        if (!result?.blob || typeof createImageBitmap !== 'function') return;
        // Inspect the encoded file, not a live viewport that may already have
        // changed. A flat scene can be intentional, so keep the download.
        bitmap = await createImageBitmap(result.blob, { resizeWidth: 64, resizeHeight: 48 });
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        const pixels = new Uint32Array(ctx.getImageData(0, 0, 64, 48).data.buffer);
        if (pixels.every(p => p === pixels[0])) this.notify(getLang() === 'vi'
          ? 'Ảnh PNG có vẻ chỉ có một màu. Kiểm tra khung hình và đối tượng hiển thị.'
          : 'PNG appears to be a single color. Check framing and object visibility.', 'warning');
      } catch (err) {
        this.notify(err.message, 'error');
      } finally {
        bitmap?.close();
      }
    };
    document.getElementById('btn-render-png')?.addEventListener('click', () => {
      capturePng({ camera: this.cameraManager?.getActiveCameraData() });
    });
    document.getElementById('btn-render-viewport')?.addEventListener('click', () => capturePng());
    ['btn-render-transparent', 'btn-render-transparent-menu'].forEach(id => {
      document.getElementById(id)?.addEventListener('click', () => {
        capturePng({ transparent: true, camera: this.cameraManager?.getActiveCameraData() });
      });
    });

    ['btn-render-animation', 'btn-file-render-animation'].forEach(id => {
      document.getElementById(id)?.addEventListener('click', () => {
        this.openRenderAnimationDialog();
      });
    });

    // Edit Actions
    document.getElementById('btn-edit-undo')?.addEventListener('click', () => this.sceneManager.undo());
    document.getElementById('btn-edit-redo')?.addEventListener('click', () => this.sceneManager.redo());
    document.getElementById('btn-edit-history')?.addEventListener('click', () => {
      this.openHistoryPanel().catch(err => this.notify(t('shell.failed') + ' · ' + err.message, 'error'));
    });
    document.getElementById('btn-edit-duplicate')?.addEventListener('click', () => {
      if (this.engine?.duplicateSelection()) this.engine.setTransformMode('translate');
    });
    document.getElementById('btn-edit-duplicate-linked')?.addEventListener('click', () => {
      this.blenderProTools?.duplicateLinkedSelection?.();
    });
    document.getElementById('btn-edit-batch-gpu')?.addEventListener('click', () => {
      this.blenderProTools?.batchSelectionToGpuInstances?.();
    });
    document.getElementById('btn-edit-delete')?.addEventListener('click', () => {
      this.engine?.deleteSelection();
    });
    document.getElementById('btn-edit-group')?.addEventListener('click', () => {
      const selected = this.sceneManager?.getSelectedObjects?.() || [];
      if (selected.length > 1) this.sceneManager.groupObjects(selected);
    });
    document.getElementById('btn-edit-ungroup')?.addEventListener('click', () => {
      const active = this.sceneManager?.getActiveObject?.();
      if (active) this.sceneManager.ungroup(active);
    });

    // Help Actions (Add menu + Left toolbar items are owned canonically by index.html + BlenderModelingSuite)
    document.getElementById('btn-help-shortcuts')?.addEventListener('click', () => {
      this._showInfoDialog(
        'Hunger Shortcuts',
        "• G: Grab / Translate\n" +
        "• R: Rotate\n" +
        "• S: Scale\n" +
        "• X / Delete: Delete selected object(s)\n" +
        "• Shift + D: Duplicate selected object(s)\n" +
        "• Numpad .: Frame Selection (Edit Mode: vertex/edge/face); F: Focus object\n" +
        "• Ctrl + Z: Undo\n" +
        "• Ctrl + Y: Redo\n" +
        "• Space: Play/Pause Timeline & Animation\n" +
        "• Ctrl + Enter: Run Script in Code Editor\n" +
        "• Shift + F12: Render viewport to PNG (F12 is reserved for DevTools)\n" +
        "• Ctrl + F12: Render Animation (Video MP4 / WebM / PNG ZIP · EEVEE & Rust Cycles)\n" +
        "• Numpad 1/3/7: Front / Right / Top (Ctrl: Back / Left / Bottom)\n" +
        "• Numpad 4/6/8/2: Orbit Left / Right / Up / Down\n" +
        "• Numpad 5: Perspective / Orthographic (or View menu)\n" +
        "• Numpad +/-: Zoom in/out\n" +
        "• 0 / Numpad 0: Toggle camera view\n" +
        "• Ctrl + G: Group selection (requires ≥ 2 objects)"
      );
    });

    document.getElementById('btn-help-ai')?.addEventListener('click', () => {
      if (this.aiCopilot) this.aiCopilot.show();
    });

    document.getElementById('btn-help-ai-settings')?.addEventListener('click', () => {
      if (this.aiCopilot) {
        this.aiCopilot.show();
        this.aiCopilot.openSettings();
      }
    });

    const switchLanguage = () => {
      const next = toggleLang();
      telemetry.track('language_changed', { lang: next });
      document.getElementById('menu-help')?.classList.remove('open');
    };
    document.getElementById('btn-lang-toggle')?.addEventListener('click', switchLanguage);
    document.getElementById('btn-help-lang')?.addEventListener('click', switchLanguage);

    const openFeedback = async () => {
      try {
        const dialog = await this._ensureFeedbackDialog();
        dialog.open();
      } catch (err) {
        this.notify(t('shell.failed') + ' · ' + err.message, 'error');
      }
    };
    document.getElementById('btn-beta-feedback')?.addEventListener('click', openFeedback);
    document.getElementById('btn-help-feedback')?.addEventListener('click', openFeedback);

    document.getElementById('btn-help-about')?.addEventListener('click', () => {
      this._showInfoDialog(
        t('about.title'),
        t('about.body'),
        { logoSrc: 'assets/brand/hunger-logo-128.png' }
      );
    });

    const openPrefs = () => {
      document.querySelectorAll('.menu-item.open').forEach((m) => m.classList.remove('open'));
      this.openPreferences('appearance').catch(err=>this._showInfoDialog(t('shell.failed'),err.message));
    };
    document.getElementById('btn-open-preferences')?.addEventListener('click', openPrefs);
    document.getElementById('btn-help-preferences')?.addEventListener('click', openPrefs);
    document.getElementById('btn-window-outliner')?.addEventListener('click', () => this._openSidebar('outliner'));
    document.getElementById('btn-window-inspector')?.addEventListener('click', () => this._openSidebar('inspector'));
    document.getElementById('btn-window-toggle-dock')?.addEventListener('click', () => this.blenderProTools?.toggleBottomDock?.());
    document.getElementById('btn-window-reset-layout')?.addEventListener('click', () => {
      if (this.dockviewWorkspace?.isActive) this.dockviewWorkspace.resetLayout();
      else {
        this.blenderProTools?.toggleBottomDock?.(false);
        this.areaManager?.restoreSingleViewport?.();
      }
    });
    document.getElementById('btn-cmd-palette')?.addEventListener('click', () => {
      this.openCommandPalette().catch(err=>this._showInfoDialog(t('shell.failed'),err.message));
    });
    document.getElementById('btn-header-export')?.addEventListener('click', () => {
      document.getElementById('btn-export-glb-options')?.click();
    });
    document.getElementById('btn-header-copilot')?.addEventListener('click', async () => {
      if (!this.aiCopilot) await this._ensureAdvancedSubsystems();
      this.aiCopilot?.toggle?.();
    });

    const mobileToolsBtn = document.getElementById('btn-mobile-tools');
    const drawerSidebarBtn = document.getElementById('btn-drawer-sidebar');
    const drawerDockBtn = document.getElementById('btn-drawer-dock');
    mobileToolsBtn?.addEventListener('click', () => {
      const next = !document.body.classList.contains('mobile-tools-open');
      document.body.classList.toggle('mobile-tools-open', next);
      if (next) document.body.classList.remove('mobile-sidebar-open', 'mobile-dock-open');
      mobileToolsBtn.classList.toggle('active', next);
      drawerSidebarBtn?.classList.remove('active');
      drawerDockBtn?.classList.remove('active');
    });
    drawerSidebarBtn?.addEventListener('click', () => {
      const next = !document.body.classList.contains('mobile-sidebar-open');
      document.body.classList.toggle('mobile-sidebar-open', next);
      if (next) document.body.classList.remove('mobile-dock-open', 'mobile-tools-open');
      drawerSidebarBtn.classList.toggle('active', next);
      drawerDockBtn?.classList.remove('active');
      mobileToolsBtn?.classList.remove('active');
      requestAnimationFrame(() => this.engine?.onResize?.());
    });
    drawerDockBtn?.addEventListener('click', () => {
      const next = !document.body.classList.contains('mobile-dock-open');
      if (next && document.body.classList.contains('app-no-bottom-dock')) {
        this.blenderProTools?.toggleBottomDock?.(false);
      }
      document.body.classList.toggle('mobile-dock-open', next);
      if (next) document.body.classList.remove('mobile-sidebar-open', 'mobile-tools-open');
      drawerDockBtn.classList.toggle('active', next);
      drawerSidebarBtn?.classList.remove('active');
      mobileToolsBtn?.classList.remove('active');
      requestAnimationFrame(() => this.engine?.onResize?.());
    });

    window.addEventListener('hunger:open-preferences', (ev) => {
      this.openPreferences(ev?.detail?.tab || 'appearance').catch(err=>this._showInfoDialog(t('shell.failed'),err.message));
    });
    window.addEventListener('hunger:open-command-palette', () => {
      this.openCommandPalette().catch(err=>this._showInfoDialog(t('shell.failed'),err.message));
    });
    window.addEventListener('hunger:open-quick-favorites', () => {
      this.openQuickFavorites().catch(err=>this._showInfoDialog(t('shell.failed'),err.message));
    });

    // Add -> Foliage / GPU Scatter quick launcher
    document.getElementById('btn-add-foliage-scatter')?.addEventListener('click', async () => {
      document.getElementById('menu-add')?.classList.remove('open');
      const instSys = this.engine?.instancingSystem;
      if (!instSys) return;
      const active = this.sceneManager?.getActiveObject?.();
      const surface = (active?.isMesh && !active.userData?.isScatterGroup) ? active : null;
      const group = await instSys.scatterOnSurface('grass', surface, {
        count: 5000,
        windSway: true,
        sceneManager: this.sceneManager,
      });
      if (group) {
        this.outliner?.render?.();
        this.inspector?.setTargetObject?.(group);
        this.notify?.(`🌿 Scattered ${group.userData.instanceCount.toLocaleString()} GPU grass instances (1 Outliner node)`, 'info');
      }
    });
  }

  // =========================================================================
  // LEFT TOOLBAR (Canonical controls wired in BlenderModelingSuite)
  // =========================================================================
  _bindToolbar() {
    // Fallback binding only when canonical markup has not been upgraded by BlenderModelingSuite.
    if (document.querySelector('aside.blender-toolbar')?.dataset.canonicalDom === '1') return;
    document.getElementById('tool-ai-fab')?.addEventListener('click', () => {
      if (this.aiCopilot) this.aiCopilot.toggle();
    });
  }

  // =========================================================================
  // VIEWPORT CONTROLS & SHADING
  // =========================================================================
  _bindViewportControls() {
    // Mode Selector (Object Mode / Edit Mode / Sculpt Mode / Paint / Weight Paint / Edit Bone / Pose Mode)
    const modeSelect = document.getElementById('viewport-mode');
    modeSelect?.addEventListener('change', (e) => {
      switchViewportMode(e.target.value, {
        engine: this.engine,
        sceneManager: this.sceneManager,
        editMode: this.editMode,
        sculptMode: this.sculptMode,
        paintMode: this.paintMode,
        rigSystem: this.rigSystem,
        notify: (msg, type) => this.notify(msg, type)
      });
      modeSelect.blur();
    });

    // Wave 2A Paint Toolbar Controls
    document.querySelectorAll('.paint-brush-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        document.querySelectorAll('.paint-brush-btn').forEach((b) => b.classList.remove('active'));
        e.currentTarget.classList.add('active');
        const raw = e.currentTarget.dataset.paintBrush;
        const brush = (this.paintMode?.mode === 'vertex-paint')
          ? ({ draw: 'mix', soften: 'blur', erase: 'subtract', smear: 'smear' }[raw] || 'mix')
          : raw;
        this.paintMode?.setBrush(brush);
      });
    });
    document.getElementById('input-paint-color')?.addEventListener('input', (e) => {
      this.paintMode?.setColor(e.target.value);
    });
    document.getElementById('select-paint-slot')?.addEventListener('change', (e) => {
      this.paintMode?.setSlot(e.target.value);
    });
    document.getElementById('slider-paint-radius')?.addEventListener('input', (e) => {
      if (!this.paintMode) return;
      this.paintMode.radius = parseFloat(e.target.value);
      const out = document.getElementById('val-paint-radius');
      if (out) out.textContent = String(this.paintMode.radius);
    });
    document.getElementById('slider-paint-strength')?.addEventListener('input', (e) => {
      if (!this.paintMode) return;
      this.paintMode.strength = parseFloat(e.target.value);
      const out = document.getElementById('val-paint-strength');
      if (out) out.textContent = String(this.paintMode.strength);
    });
    document.getElementById('btn-paint-symx')?.addEventListener('click', (e) => {
      if (!this.paintMode) return;
      this.paintMode.symmetryX = !this.paintMode.symmetryX;
      e.currentTarget.classList.toggle('active', this.paintMode.symmetryX);
    });
    document.getElementById('btn-paint-fill')?.addEventListener('click', () => {
      if (!this.paintMode) return;
      if (this.paintMode.mode === 'vertex-paint') {
        this.paintMode.fillVertexColor();
      } else if (this.paintMode.targetMesh) {
        const info = this.paintMode.ensureMaterialAndSlot(this.paintMode.targetMesh, this.paintMode.activeSlot);
        const layer = info?.stack?.getActiveLayer(this.paintMode.activeSlot);
        if (layer) {
          const snapBefore = info.stack.snapshotSlot(this.paintMode.activeSlot);
          const col = new THREE.Color(this.paintMode.colorHex);
          const rgb = { r: 1, g: 1, b: 1 };
          col.getRGB(rgb, THREE.SRGBColorSpace);
          layer.surface.fill(Math.round(rgb.r * 255), Math.round(rgb.g * 255), Math.round(rgb.b * 255), 255);
          info.stack.compositeSlot(this.paintMode.activeSlot);
          this.paintMode._emitTextureUpdated?.();
          this.paintMode._notifyRender?.();
          const snapAfter = info.stack.snapshotSlot(this.paintMode.activeSlot);
          import('./core/paint-commands.js').then(({ PaintLayerStateCommand }) => {
            this.paintMode._recordCommand(new PaintLayerStateCommand(info.stack, this.paintMode.activeSlot, snapBefore, snapAfter));
          }).catch(() => {});
        }
      }
    });
    document.getElementById('btn-paint-dirty-vc')?.addEventListener('click', () => {
      this.paintMode?.dirtyVertexColors();
    });

    const blurOnMouseClick = (el, fn) => {
      el?.addEventListener('click', (e) => {
        fn(e);
        if (e.detail > 0) e.currentTarget?.blur?.();
      });
    };

    // Edit Mode Selection Mode Pills (Vertex / Edge / Face)
    blurOnMouseClick(document.getElementById('btn-mode-vertex'), () => {
      this.editMode?.setMode('vertex');
    });
    blurOnMouseClick(document.getElementById('btn-mode-edge'), () => {
      this.editMode?.setMode('edge');
    });
    blurOnMouseClick(document.getElementById('btn-mode-face'), () => {
      this.editMode?.setMode('face');
    });

    // Edit Mode Modeling Action Buttons
    blurOnMouseClick(document.getElementById('btn-edit-extrude'), () => {
      this.editMode?.extrude();
    });
    blurOnMouseClick(document.getElementById('btn-edit-inset'), () => {
      this.editMode?.inset();
    });
    blurOnMouseClick(document.getElementById('btn-edit-subdivide'), () => {
      this.editMode?.subdivide();
    });
    blurOnMouseClick(document.getElementById('btn-edit-bevel'), () => {
      if (this.modelingSuite) return this.modelingSuite.runBevelWithAdjust();
      try { this.editMode?.bevel(); } catch (err) { this.notify(err.message, 'warning'); }
    });
    blurOnMouseClick(document.getElementById('btn-edit-poke'), () => {
      this.editMode?.pokeFaces();
    });
    blurOnMouseClick(document.getElementById('btn-edit-linked'), () => {
      this.editMode?.selectLinked();
    });

    // Sculpt Mode UI Controls
    document.querySelectorAll('.sculpt-brush-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const brush = e.currentTarget.dataset.brush;
        this.sculptMode?.setBrush(brush);
      });
    });

    document.getElementById('btn-sculpt-symmetry')?.addEventListener('click', () => {
      if (this.sculptMode) {
        this.sculptMode.setSymmetry(!this.sculptMode.symmetryX);
      }
    });

    const radiusSlider = document.getElementById('slider-sculpt-radius');
    const radiusVal = document.getElementById('val-sculpt-radius');
    radiusSlider?.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      this.sculptMode?.setRadius(val);
      if (radiusVal) radiusVal.textContent = val.toFixed(2);
    });

    const strengthSlider = document.getElementById('slider-sculpt-strength');
    const strengthVal = document.getElementById('val-sculpt-strength');
    strengthSlider?.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      this.sculptMode?.setStrength(val);
      if (strengthVal) strengthVal.textContent = val.toFixed(2);
    });
    document.getElementById('btn-sculpt-mask-invert')?.addEventListener('click', () => {
      this.sculptMode?.invertMask();
    });
    document.getElementById('btn-sculpt-mask-clear')?.addEventListener('click', () => {
      this.sculptMode?.clearMask();
    });
    const voxelInput = document.getElementById('input-sculpt-voxel-size');
    voxelInput?.addEventListener('change', (e) => {
      this.sculptMode?.setVoxelSize(parseFloat(e.target.value));
    });
    document.getElementById('btn-sculpt-remesh')?.addEventListener('click', () => {
      const v = voxelInput ? parseFloat(voxelInput.value) : undefined;
      this.sculptMode?.voxelRemesh(v);
    });
    document.getElementById('btn-sculpt-dyntopo')?.addEventListener('click', () => {
      if (this.sculptMode) this.sculptMode.setDyntopo(!this.sculptMode.dyntopoEnabled);
    });
    document.getElementById('input-sculpt-dyntopo-detail')?.addEventListener('change', (e) => {
      if (this.sculptMode) this.sculptMode.setDyntopo(this.sculptMode.dyntopoEnabled, parseFloat(e.target.value));
    });
    document.getElementById('btn-edit-delete-geometry')?.addEventListener('click', () => {
      this.editMode?.deleteSelection();
    });

    // Shading Modes
    document.getElementById('btn-toggle-no-shader')?.addEventListener('click', () => {
      this.toggleNoShaderMode();
    });
    const shadingPills = document.querySelectorAll('.shading-pill-btn[id^="shading-"][data-mode]');
    shadingPills.forEach(btn => {
      btn.addEventListener('click', () => {
        shadingPills.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const mode = btn.dataset.mode;
        this.currentShadingMode = mode;
        this._applyShadingMode(mode);
      });
    });

    // Toggle Grid
    let gridVisible = true;
    document.getElementById('btn-toggle-grid')?.addEventListener('click', (e) => {
      gridVisible = !gridVisible;
      if (this.engine.gridHelper) {
        this.engine.gridHelper.visible = gridVisible;
      }
      e.currentTarget.style.color = gridVisible ? 'var(--b-text-secondary)' : 'var(--b-text-dim)';
    });

    // Focus Object
    document.getElementById('btn-focus-object')?.addEventListener('click', () => {
      this.engine.focusSelection();
    });

    // Camera View (Numpad 0)
    document.getElementById('btn-toggle-camera-view')?.addEventListener('click', (e) => {
      if (!this.cameraManager) return;
      const selected = this.sceneManager.getActiveObject();
      const active = this.cameraManager.toggleViewCamera(selected);
      e.currentTarget.classList.toggle('active', !!active);
    });

    window.addEventListener('blender:cameraViewChanged', (e) => {
      document.getElementById('btn-toggle-camera-view')?.classList.toggle('active', !!e.detail?.active);
    });

    // Update Viewport Selection Info tag and mode selector options
    const syncSelectionInfo = (active) => {
      const tag = document.getElementById('vp-selection-info');
      if (tag) {
        if (active) {
          tag.textContent = 'Selected: ';
          const strong = document.createElement('strong');
          strong.textContent = active.name || 'Object';
          tag.appendChild(strong);
        } else {
          tag.textContent = 'No Selection';
        }
      }
      syncViewportModeOptions(active, this.sceneManager, this.rigSystem);
    };
    this.sceneManager.on('selectionChanged', ({ active }) => syncSelectionInfo(active));
    this.sceneManager.on('reparentBlocked', () => this.notify(getLang() === 'vi'
      ? 'Thao tác này sẽ làm biến dạng mô hình. Kiểm tra trục có tỷ lệ bằng 0 hoặc các trục co giãn không đều của nhóm cha.'
      : 'This would distort the model. Check for zero or non-uniform scale on parent groups.', 'warning'));
    window.addEventListener('blender:objectRenamed', (ev) => {
      const active = this.sceneManager.getActiveObject?.();
      if (active && (!ev?.detail?.uuid || active.uuid === ev.detail.uuid)) {
        syncSelectionInfo(active);
      }
    });
    syncSelectionInfo(this.sceneManager.getActiveObject?.() || null);
  }

  _setMeshWireframeState(obj, enabled) {
    if (!obj?.isMesh || !obj.material || obj.userData?.isSystemObject) return;
    if (this.matcapStudio && this.matcapStudio.isMatCapActive && obj.material?.userData?.isMatCapMaterial) {
      const styleId = obj.material.userData.matcapStyleId || this.matcapStudio.currentStyle;
      obj.material = this.matcapStudio.getMaterial(styleId, {
        flatShading: !!obj.material.flatShading,
        wireframe: Boolean(enabled),
      });
      return;
    }
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (!m || m.userData?.isMatCapMaterial) continue;
      if (enabled) {
        if (m.userData._preShadingWire === undefined) {
          m.userData._preShadingWire = !!m.wireframe;
        }
        m.wireframe = true;
      } else if (m.userData?._preShadingWire !== undefined) {
        m.wireframe = m.userData._preShadingWire;
        delete m.userData._preShadingWire;
      } else {
        m.wireframe = false;
      }
    }
  }

  _setMeshFlatLighting(enabled) {
    const sc = this.sceneManager?.scene;
    if (!sc) return;
    sc.traverse((obj) => {
      if (!obj.isMesh || !obj.material || obj.userData?.isSystemObject || obj.userData?.isHelper) return;
      if (enabled) {
        if (obj.userData.__preFlatMaterial !== undefined) return;
        obj.userData.__preFlatMaterial = obj.material;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        const flatMats = mats.map((m) => {
          const baseColor = m?.color?.clone ? m.color.clone() : new THREE.Color(0xd0d3d8);
          return new THREE.MeshBasicMaterial({
            color: baseColor,
            map: m?.map || null,
            vertexColors: Boolean(m?.vertexColors),
            wireframe: Boolean(m?.wireframe),
            side: m?.side ?? THREE.FrontSide,
            userData: { isFlatProxyMaterial: true },
          });
        });
        obj.material = Array.isArray(obj.material) ? flatMats : flatMats[0];
      } else if (obj.userData.__preFlatMaterial !== undefined) {
        const prev = Array.isArray(obj.material) ? obj.material : [obj.material];
        obj.material = obj.userData.__preFlatMaterial;
        delete obj.userData.__preFlatMaterial;
        prev.forEach((m) => {
          if (m?.userData?.isFlatProxyMaterial) {
            try { m.dispose(); } catch (_) {}
          }
        });
      }
    });
    this.sceneManager?.requestRender?.();
  }

  _applyShadingMode(mode) {
    const lightingType = this.shadingPopover?.currentLightingType || 'studio';
    if ((mode === 'material' || mode === 'rendered') && this.noShaderModeActive) {
      this.toggleNoShaderMode(false, { restoreOnly: true });
    }
    if (mode !== 'solid' || lightingType !== 'flat') {
      this._setMeshFlatLighting(false);
    }

    if (mode === 'wireframe') {
      if (this.matcapStudio?.isMatCapActive) {
        this._wireframeSuspendedMatCap = true;
        this.matcapStudio.toggleMatCapMode(false);
      }
      this.sceneManager.traverseObjects((obj) => this._setMeshWireframeState(obj, true));
    } else if (mode === 'solid') {
      this.sceneManager.traverseObjects((obj) => this._setMeshWireframeState(obj, false));
      const wantMatcap = this.shadingPopover
        ? (lightingType === 'matcap' || (this._wireframeSuspendedMatCap && lightingType !== 'flat' && lightingType !== 'studio'))
        : Boolean(this._wireframeSuspendedMatCap);
      this._wireframeSuspendedMatCap = false;
      if (this.matcapStudio) {
        this.matcapStudio.toggleMatCapMode(Boolean(wantMatcap));
      }
      if (lightingType === 'flat') {
        this._setMeshFlatLighting(true);
      }
    } else if (mode === 'material') {
      this._wireframeSuspendedMatCap = false;
      this.matcapStudio?.toggleMatCapMode(false);
      if (this.environmentStudio && !this.environmentStudio.hdriEnabled) {
        this.environmentStudio.enableHdri(true);
      }
      if (this.engine?.renderer?.shadowMap) {
        if (this._savedShadowMapForMaterial === undefined) {
          this._savedShadowMapForMaterial = this.engine.renderer.shadowMap.enabled;
        }
        this.engine.renderer.shadowMap.enabled = false;
      }
      this.sceneManager.traverseObjects((obj) => this._setMeshWireframeState(obj, false));
    } else if (mode === 'rendered') {
      this._wireframeSuspendedMatCap = false;
      this.matcapStudio?.toggleMatCapMode(false);
      if (this.environmentStudio && !this.environmentStudio.hdriEnabled) {
        this.environmentStudio.enableHdri(true);
      }
      if (this.engine?.renderer?.shadowMap) {
        this.engine.renderer.shadowMap.enabled = true;
        this.engine.renderer.shadowMap.needsUpdate = true;
        delete this._savedShadowMapForMaterial;
      }
      if (this.engine?.rasterRenderer?.preset === 'fast') {
        this.engine.rasterRenderer.setPreset('studio');
      }
      this.sceneManager.traverseObjects((obj) => this._setMeshWireframeState(obj, false));
    }

    if (mode !== 'material' && this._savedShadowMapForMaterial !== undefined && this.engine?.renderer?.shadowMap) {
      this.engine.renderer.shadowMap.enabled = this._savedShadowMapForMaterial;
      delete this._savedShadowMapForMaterial;
    }
    this.sceneManager?.requestRender?.();
  }

  // =========================================================================
  // BOTTOM DOCK & TIMELINE
  // =========================================================================
  _bindBottomDock() {
    const dockTabsEl = document.querySelector('.dock-tabs');
    if (dockTabsEl) {
      dockTabsEl.addEventListener('wheel', (e) => {
        if (dockTabsEl.scrollWidth <= dockTabsEl.clientWidth) return;
        const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        if (delta !== 0) {
          dockTabsEl.scrollLeft += delta;
          e.preventDefault();
        }
      }, { passive: false });
    }

    const tabs = document.querySelectorAll('.dock-tab');
    let pendingDockFrame;
    const activateTab = (tab) => {
      this.modelingSuite?.clearLastOp();
      cancelAnimationFrame(pendingDockFrame);
      tabs.forEach(t => {
        const isTarget = t === tab;
        t.classList.toggle('active', isTarget);
        t.setAttribute('aria-selected', isTarget ? 'true' : 'false');
      });
      tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      const paneId = tab.dataset.pane;
      document.querySelectorAll('.dock-pane').forEach(p => p.classList.remove('active'));
      document.getElementById(paneId)?.classList.add('active');
      return paneId;
    };
    tabs.forEach(tab => {
      if (!tab.hasAttribute('role')) tab.setAttribute('role', 'tab');
      if (!tab.hasAttribute('tabindex')) tab.setAttribute('tabindex', '0');
      if (!tab.hasAttribute('aria-selected')) tab.setAttribute('aria-selected', tab.classList.contains('active') ? 'true' : 'false');
      if (tab.dataset.pane && !tab.hasAttribute('aria-controls')) tab.setAttribute('aria-controls', tab.dataset.pane);
      tab.addEventListener('keydown', (e) => {
        const visibleTabs = [...tabs].filter(t => t.offsetParent !== null);
        const idx = visibleTabs.indexOf(tab);
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          tab.click();
          return;
        }
        if (!visibleTabs.length || idx === -1) return;
        let nextIdx = -1;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % visibleTabs.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + visibleTabs.length) % visibleTabs.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = visibleTabs.length - 1;
        if (nextIdx >= 0) {
          e.preventDefault();
          const nextTab = visibleTabs[nextIdx];
          nextTab.focus();
          nextTab.click();
        }
      });
      tab.addEventListener('click', () => {
        const paneId = activateTab(tab);

        if (paneId === 'dock-timeline' && this.timelineUI && !window.ResizeObserver) {
          pendingDockFrame = requestAnimationFrame(() => {
            if (tab.classList.contains('active')) this.timelineUI._updateTrackView();
          });
        } else if (paneId === 'dock-graph-editor' && this.graphEditor) {
          const dock = document.getElementById('bottom-dock');
          const dockH = dock ? dock.getBoundingClientRect().height : 0;
          if (dock && dockH < 280) {
            const targetH = Math.round(Math.min(window.innerHeight * 0.44, 300));
            if (!this.dockviewWorkspace?.setBottomDockHeight?.(targetH)) {
              dock.style.height = `${targetH}px`;
              this.engine.onResize();
            }
          }
          this.graphEditor.onShow();
        } else if (paneId === 'dock-uv-editor' && this.uvEditor) {
          const dock = document.getElementById('bottom-dock');
          const dockH = dock ? dock.getBoundingClientRect().height : 0;
          if (dock && dockH < 320) {
            const targetH = Math.round(Math.min(window.innerHeight * 0.48, 380));
            if (!this.dockviewWorkspace?.setBottomDockHeight?.(targetH)) {
              dock.style.height = `${targetH}px`;
              this.engine.onResize();
            }
          }
        } else if (paneId === 'dock-shader-editor') {
          this.ensureShaderEditor().catch(err => console.error('[ShaderEditor] Open failed:', err));
        } else if (paneId === 'dock-asset-browser' && this.assetBrowser) {
          if (typeof this.assetBrowser.activate === 'function') {
            this.assetBrowser.activate();
          } else {
            this.assetBrowser.render();
          }
        } else if (paneId === 'dock-physics' && this.physicsPanel) {
          const refresh = () => {
            if (tab.classList.contains('active')) this.physicsPanel.refresh();
          };
          pendingDockFrame = requestAnimationFrame(refresh);
          if (!this.simulationManager.ready) {
            this.simulationManager.ensureInit().then(() => {
              if (tab.classList.contains('active')) this.physicsPanel.refreshStatus();
            }).catch(error => console.warn('[Physics] Initialization failed', error));
          }
        } else if (paneId === 'dock-mocap' && this.mocapUI) {
          const dock = document.getElementById('bottom-dock');
          if (this.currentWorkspace !== 'motion' && dock && dock.getBoundingClientRect().height < 420) {
            const targetH = Math.round(Math.min(window.innerHeight * 0.62, 560));
            if (!this.dockviewWorkspace?.setBottomDockHeight?.(targetH)) {
              dock.style.height = `${targetH}px`;
              this.engine.onResize();
            }
          }
          // Video ResizeObserver follows later size changes.
          this.mocapUI.onShow();
        }
      });
    });

    // Timeline Play / Rewind are bound once by TimelineUI (_bindHeaderSync).

    // Bottom Dock Tab Overflow Navigation (prev/next + Panels menu for smaller screens)
    const navWrap = document.getElementById('dock-tabs-nav');
    const prevBtn = document.getElementById('btn-dock-tabs-prev');
    const nextBtn = document.getElementById('btn-dock-tabs-next');
    const menuBtn = document.getElementById('btn-dock-tabs-menu');
    if (dockTabsEl && navWrap) {
      let overflowMenu = document.getElementById('dock-tabs-overflow-menu');
      if (!overflowMenu) {
        overflowMenu = document.createElement('div');
        overflowMenu.id = 'dock-tabs-overflow-menu';
        overflowMenu.className = 'dock-tabs-overflow-menu';
        overflowMenu.hidden = true;
        document.body.appendChild(overflowMenu);
      }

      const updateTabNavState = () => {
        const { scrollWidth, clientWidth, scrollLeft } = dockTabsEl;
        navWrap.classList.toggle('has-overflow', scrollWidth > clientWidth + 2);
        if (prevBtn) prevBtn.disabled = scrollLeft <= 1;
        if (nextBtn) nextBtn.disabled = scrollLeft + clientWidth >= scrollWidth - 2;
      };

      const closeOverflowMenu = () => {
        overflowMenu.hidden = true;
        menuBtn?.setAttribute('aria-expanded', 'false');
      };

      const renderOverflowMenu = () => {
        overflowMenu.innerHTML = '';
        tabs.forEach((tab) => {
          if (tab.hidden || window.getComputedStyle(tab).display === 'none') return;
          const item = document.createElement('button');
          item.type = 'button';
          item.dataset.pane = tab.dataset.pane;
          item.className = 'dock-overflow-item' + (tab.classList.contains('active') ? ' active' : '');
          const label = tab.querySelector('span:first-child')?.textContent?.trim() || tab.textContent.trim();
          const badge = tab.querySelector('.dock-tab-badge')?.textContent?.trim() || '';
          const titleSpan = document.createElement('span');
          titleSpan.textContent = label;
          item.appendChild(titleSpan);
          if (badge) {
            const badgeSpan = document.createElement('span');
            badgeSpan.className = 'dock-tab-badge';
            badgeSpan.textContent = badge;
            item.appendChild(badgeSpan);
          }
          item.addEventListener('click', () => {
            closeOverflowMenu();
            tab.click();
          });
          overflowMenu.appendChild(item);
        });
      };

      prevBtn?.addEventListener('click', () => {
        dockTabsEl.scrollBy({ left: -240, behavior: 'smooth' });
      });
      nextBtn?.addEventListener('click', () => {
        dockTabsEl.scrollBy({ left: 240, behavior: 'smooth' });
      });
      menuBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!overflowMenu.hidden) {
          closeOverflowMenu();
          return;
        }
        renderOverflowMenu();
        overflowMenu.hidden = false;
        menuBtn.setAttribute('aria-expanded', 'true');
        const r = menuBtn.getBoundingClientRect();
        const mh = Math.min(overflowMenu.scrollHeight || 300, 360);
        const top = Math.max(8, r.top - mh - 6);
        const left = Math.max(8, Math.min(window.innerWidth - 232, r.right - 220));
        overflowMenu.style.top = `${top}px`;
        overflowMenu.style.left = `${left}px`;
      });

      document.addEventListener('click', (e) => {
        if (!overflowMenu.hidden && !overflowMenu.contains(e.target) && e.target !== menuBtn) {
          closeOverflowMenu();
        }
      });
      dockTabsEl.addEventListener('scroll', updateTabNavState, { passive: true });
      window.addEventListener('resize', () => {
        closeOverflowMenu();
        updateTabNavState();
      });
      if (window.ResizeObserver) {
        let tabNavRaf = 0;
        new ResizeObserver(() => {
          if (tabNavRaf) return;
          tabNavRaf = requestAnimationFrame(() => {
            tabNavRaf = 0;
            updateTabNavState();
          });
        }).observe(dockTabsEl);
      } else {
        requestAnimationFrame(updateTabNavState);
      }
    }
  }

  // =========================================================================
  // WORKSPACE SWITCHER (Clean Motion Workspace + Advanced DCC Toggle)
  // =========================================================================
  _openSidebar(id) {
    if (this.dockviewWorkspace?.isActive) return this.dockviewWorkspace.openSidebar(id);
    const sidebar = document.getElementById('sidebar-right');
    if (sidebar) sidebar.style.removeProperty('display');
    if (window.matchMedia('(max-width: 860px)').matches && !document.body.classList.contains('mobile-sidebar-open')) {
      document.getElementById('btn-drawer-sidebar')?.click();
    }
    const el = document.getElementById(id + '-panel');
    return Boolean(el?.offsetWidth && el.offsetHeight);
  }

  async setWorkspace(ws) {
    this.editMode?.cancelPendingEntry?.();
    const request = ++this._workspaceRequest;
    const targetWs = String(ws || 'layout').toLowerCase();
    if (this.currentWorkspace !== targetWs) this.modelingSuite?.clearLastOp();
    const tabs = document.querySelectorAll('.workspace-tab');
    const bottomDock = document.getElementById('bottom-dock');

    if (targetWs === 'motion') {
      if (this.editMode?.isActive) this.editMode.exit();
      if (window.sculptMode?.isActive) window.sculptMode.exit();
      document.body.classList.add('workspace-motion');
      this.areaManager?.setMotionMode(true);
      this.dockviewWorkspace?.setMotionMode?.(true);
      this.currentWorkspace = 'motion';
      tabs.forEach((t) => t.classList.toggle('active', t.dataset.workspace === 'motion'));
      if (this.blenderProTools?.isBottomDockHidden?.()) {
        this.blenderProTools.toggleBottomDock(false);
      }
      sizeMotionDock();
      document.querySelector('.dock-tab[data-pane="dock-mocap"]')?.click();
      telemetry.setWorkspace('motion');
      this.engine?.onResize?.();
      return;
    }

    // Leaving Motion mode (Advanced / Layout / Modeling / Scripting / AI / Viewport)
    // Keep the current layout intact until the requested workspace can commit.
    if (!this._advancedLoaded) {
      try {
        await this._ensureAdvancedSubsystems();
      } catch (error) {
        if (request === this._workspaceRequest) {
          console.warn('[Workspace] Load failed', error);
          this.notify(getLang() === 'vi' ? 'Không tải được không gian làm việc. Hãy thử lại.' : 'Workspace failed to load. Please try again.', 'error');
        }
        return false;
      }
      if (request !== this._workspaceRequest) return false;
    }
    if (targetWs === 'ai' && !this.aiCopilot) {
      this.notify(t('shell.failed'), 'error');
      return false;
    }
    document.body.classList.remove('workspace-motion');
    this.dockviewWorkspace?.setMotionMode?.(false);
    this.areaManager?.setMotionMode(false);

    const effectiveWs = targetWs === 'advanced' ? 'layout' : targetWs;
    if (effectiveWs !== 'modeling') {
      if (this.editMode?.isActive) this.editMode.exit();
      if (window.sculptMode?.isActive) window.sculptMode.exit();
    }
    const leavingMotion = this.currentWorkspace === 'motion';
    this.currentWorkspace = effectiveWs;
    if (leavingMotion) this._restoreAddons();
    tabs.forEach((t) => t.classList.toggle('active', t.dataset.workspace === effectiveWs));
    telemetry.setWorkspace(targetWs === 'advanced' ? 'advanced' : effectiveWs);

    if (effectiveWs === 'viewport') {
      this.blenderProTools?.toggleBottomDock(true);
      this.engine?.onResize?.();
      return;
    }

    if (this.blenderProTools?.isBottomDockHidden?.()) {
      this.blenderProTools.toggleBottomDock(false);
    }

    if (effectiveWs === 'scripting') {
      if (bottomDock) bottomDock.style.height = 'min(52dvh, 450px)';
      document.querySelector('.dock-tab[data-pane="dock-scripting"]')?.click();
    } else if (effectiveWs === 'modeling') {
      if (bottomDock) bottomDock.style.height = '';
      const active = this.sceneManager ? this.sceneManager.getActiveObject() : null;
      let targetMesh = resolveEditableMesh(active, this.sceneManager);
      if (!targetMesh && this.sceneManager) {
        const objs = this.sceneManager.getSelectableObjects();
        for (const obj of objs) {
          const resolved = resolveEditableMesh(obj, this.sceneManager);
          if (resolved) {
            targetMesh = resolved;
            this.sceneManager.select(obj);
            break;
          }
        }
      }
      if (targetMesh && this.editMode) {
        const pending = this.editMode.prepareEntry?.(targetMesh);
        if (pending && !(await pending)) return false;
        this.editMode.enter(targetMesh);
      } else {
        console.warn('[Workspace] Modeling requires a mesh in the scene.');
      }
    } else if (effectiveWs === 'ai') {
      if (bottomDock) bottomDock.style.height = 'min(48dvh, 420px)';
      document.querySelector('.dock-tab[data-pane="dock-scripting"]')?.click();
      if (this.aiCopilot) this.aiCopilot.show();
    } else {
      if (bottomDock) bottomDock.style.height = '';
    }
    this.engine?.onResize?.();
  }

  async _promptSaveCustomWorkspace() {
    const suggested = `Custom ${(this.userPreferences?.get('savedWorkspaces')?.length || 0) + 1}`;
    const rawName = await requestDecision(t('shell.workspace'), { initial:suggested });
    if (!rawName || !rawName.trim()) return null;
    const activeDockTab = document.querySelector('.dock-tab.active');
    const saved = this.userPreferences.saveCustomWorkspace({
      name: rawName.trim(),
      baseWorkspace: this.currentWorkspace || 'layout',
      dockHidden: Boolean(this.blenderProTools?.isBottomDockHidden?.()),
      activeDockPane: activeDockTab?.dataset?.pane || 'dock-scripting',
      sidebarSide: this.userPreferences.get('sidebarSide') || 'right',
      panelRatios: { ...(this.userPreferences.get('panelRatios') || { sidebarVw: 21, dockDvh: 21 }) },
      dockviewLayout: this.dockviewWorkspace?.exportLayout?.() || null,
      areaTree: this.areaManager?.exportLayout?.() || null,
    });
    this._renderCustomWorkspaces();
    return saved;
  }

  async _applyCustomWorkspace(ws) {
    if (!ws) return;
    const switching = this.setWorkspace(ws.baseWorkspace || 'layout');
    const request = this._workspaceRequest;
    if (await switching === false) return;
    if (request !== this._workspaceRequest) return;
    this.userPreferences.update({
      sidebarSide: ws.sidebarSide === 'left' ? 'left' : 'right',
      panelRatios: ws.panelRatios || { sidebarVw: 21, dockDvh: 21 },
    });
    if (ws.dockviewLayout && this.dockviewWorkspace?.importLayout) {
      this.dockviewWorkspace.importLayout(ws.dockviewLayout);
    }
    if (typeof ws.dockHidden === 'boolean') {
      this.blenderProTools?.toggleBottomDock?.(ws.dockHidden);
    }
    if (ws.activeDockPane) {
      document.querySelector(`.dock-tab[data-pane="${ws.activeDockPane}"]`)?.click();
    }
    if (ws.areaTree && this.areaManager?.importLayout) {
      this.areaManager.importLayout(ws.areaTree);
    }
    document.querySelectorAll('.workspace-tab, .custom-workspace-tab').forEach((el) => {
      el.classList.toggle('active', el.dataset.customWsId === ws.id);
    });
  }

  _renderCustomWorkspaces() {
    const host = document.getElementById('custom-workspace-tabs');
    if (!host) return;
    host.innerHTML = '';
    const items = this.userPreferences?.get('savedWorkspaces') || [];
    for (const ws of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'custom-workspace-tab';
      btn.dataset.customWsId = ws.id;
      btn.textContent = ws.name;
      btn.title = `${ws.name} (Click to load · Right-click to remove)`;
      btn.addEventListener('click', () => this._applyCustomWorkspace(ws).catch(err => this.notify(err.message, 'error')));
      btn.addEventListener('contextmenu', async (e) => {
        e.preventDefault();
        if (await requestDecision(`${t('shell.remove')} "${ws.name}"?`, {danger:true})) {
          this.userPreferences.deleteCustomWorkspace(ws.id);
          this._renderCustomWorkspaces();
        }
      });
      host.appendChild(btn);
    }
  }

  _bindWorkspaceTabs() {
    const strip = document.getElementById('workspace-tabs');
    if (strip) {
      const reveal = () => {
        const active = strip.querySelector('.active');
        if (!active || !strip.clientWidth || strip.scrollWidth <= strip.clientWidth) return;
        const rect = active.getBoundingClientRect();
        const area = strip.getBoundingClientRect();
        if (rect.left < area.left) strip.scrollLeft += rect.left - area.left;
        else if (rect.right > area.right) strip.scrollLeft += rect.right - area.right;
      };
      const sync = () => {
        for (const el of strip.querySelectorAll('[data-workspace],[data-custom-ws-id]'))
          el.setAttribute('aria-pressed', String(el.classList.contains('active')));
        reveal();
      };
      new MutationObserver(sync).observe(strip, {subtree:true,childList:true,attributes:true,attributeFilter:['class']});
      new ResizeObserver(reveal).observe(strip);
      sync();
    }
    const tabs = document.querySelectorAll('.workspace-tab');
    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const ws = tab.dataset.workspace;
        this.setWorkspace(ws).then(ok => {
          if (ok !== false) document.querySelectorAll('.custom-workspace-tab').forEach(el => el.classList.remove('active'));
        }).catch(err => this.notify(err.message, 'error'));
      });
    });
    document.getElementById('btn-save-custom-workspace')?.addEventListener('click', () => {
      this._promptSaveCustomWorkspace();
    });
    this._renderCustomWorkspaces();
  }

  // =========================================================================
  // DRAGGABLE SPLITTERS / RESIZERS
  // =========================================================================
  _bindResizers() {
    // Horizontal Resizer (Viewport <-> Bottom Dock)
    const resizerDock = document.getElementById('resizer-bottom-dock');
    const bottomDock = document.getElementById('bottom-dock');
    let isDraggingDock = false;

    resizerDock?.addEventListener('mousedown', () => {
      if (this.dockviewWorkspace?.isActive) return;
      isDraggingDock = true;
      resizerDock.classList.add('resizing');
      document.body.style.cursor = 'row-resize';
    });

    // Vertical Resizer (Center <-> Right Sidebar)
    const resizerSidebar = document.getElementById('resizer-sidebar');
    const sidebarRight = document.getElementById('sidebar-right');
    let isDraggingSidebar = false;

    resizerSidebar?.addEventListener('mousedown', () => {
      if (this.dockviewWorkspace?.isActive) return;
      isDraggingSidebar = true;
      resizerSidebar.classList.add('resizing');
      document.body.style.cursor = 'col-resize';
    });

    // Horizontal Resizer (Outliner <-> Inspector inside Right Sidebar)
    const resizerInspector = document.getElementById('resizer-inspector');
    const outlinerPanel = document.getElementById('outliner-panel');
    let isDraggingInspector = false;

    resizerInspector?.addEventListener('mousedown', (e) => {
      if (this.dockviewWorkspace?.isActive) return;
      e.preventDefault();
      isDraggingInspector = true;
      resizerInspector.classList.add('resizing');
      document.body.style.cursor = 'row-resize';
    });

    let moveFrame = null;
    let lastMove;
    const applyMove = () => {
      moveFrame = null;
      const e = lastMove;
      lastMove = null;
      if (isDraggingDock && bottomDock) {
        const newHeight = window.innerHeight - e.clientY;
        const minH = 148;
        const maxH = Math.max(240, window.innerHeight * 0.72);
        if (newHeight >= minH && newHeight <= maxH) {
          const dvh = Math.max(14, Math.min(65, (newHeight / Math.max(1, window.innerHeight)) * 100));
          document.documentElement.style.setProperty('--user-dock-vh', `${dvh.toFixed(2)}dvh`);
          bottomDock.style.height = '';
          if (!this.engine.resizeObserver) this.engine.onResize();
        }
      }
      if (isDraggingSidebar && sidebarRight) {
        const isLeft = document.body.dataset.sidebarSide === 'left';
        const toolbarW = isLeft ? (document.querySelector('.blender-toolbar')?.getBoundingClientRect?.().width || 44) : 0;
        const newWidth = isLeft ? (e.clientX - toolbarW) : (window.innerWidth - e.clientX);
        if (newWidth >= 240 && newWidth <= 520) {
          const vw = Math.max(14, Math.min(42, (newWidth / Math.max(1, window.innerWidth)) * 100));
          document.documentElement.style.setProperty('--user-sidebar-vw', `${vw.toFixed(2)}vw`);
          sidebarRight.style.width = '';
          if (!this.engine.resizeObserver) this.engine.onResize();
        }
      }
      if (isDraggingInspector && outlinerPanel && sidebarRight) {
        const sbRect = sidebarRight.getBoundingClientRect();
        const maxH = Math.max(160, sbRect.height - 160);
        const newOutlinerH = Math.max(100, Math.min(maxH, e.clientY - sbRect.top));
        outlinerPanel.style.height = `${newOutlinerH}px`;
      }
    };

    window.addEventListener('mousemove', e => {
      if (!isDraggingDock && !isDraggingSidebar && !isDraggingInspector) return;
      lastMove = e;
      if (moveFrame === null) moveFrame = requestAnimationFrame(applyMove);
    });
    const finish = () => {
      if (isDraggingDock || isDraggingSidebar || isDraggingInspector) {
        if (moveFrame !== null) {
          cancelAnimationFrame(moveFrame);
          applyMove();
        }
        const wasDockOrSidebar = isDraggingDock || isDraggingSidebar;
        isDraggingDock = false;
        isDraggingSidebar = false;
        isDraggingInspector = false;
        resizerDock?.classList.remove('resizing');
        resizerSidebar?.classList.remove('resizing');
        resizerInspector?.classList.remove('resizing');
        document.body.style.cursor = '';
        if (wasDockOrSidebar && this.userPreferences) {
          const vwRaw = parseFloat(document.documentElement.style.getPropertyValue('--user-sidebar-vw'));
          const vhRaw = parseFloat(document.documentElement.style.getPropertyValue('--user-dock-vh'));
          const cur = this.userPreferences.get('panelRatios') || { sidebarVw: 23, dockDvh: 25 };
          this.userPreferences.update({
            panelRatios: {
              sidebarVw: Number.isFinite(vwRaw) ? Number(vwRaw.toFixed(2)) : cur.sidebarVw,
              dockDvh: Number.isFinite(vhRaw) ? Number(vhRaw.toFixed(2)) : cur.dockDvh,
            },
          });
        }
      }
    };
    window.addEventListener('mouseup', finish);
    window.addEventListener('blur', finish);
  }

  // =========================================================================
  // GLOBAL KEYBOARD SHORTCUTS
  // =========================================================================
  _bindShortcuts() {
    window.addEventListener('keydown', (e) => {
      // If Modal Transform (G/R/S) is active, it handles its own keyboard input
      if (this.modalTransform && this.modalTransform.isActive) {
        return;
      }

      // Dialogs, IME composition, and already-handled events own the keyboard completely.
      if (e.defaultPrevented || e.isComposing || hasModalOverlay()) {
        return;
      }

      const pressedCombo = keyEventToCombo(e);
      const typing = isTextEntryTarget();

      // Rebindable global shortcuts (single-owner: if blenderProTools is active, capture phase
      // already handled/swallowed them; here we cover Motion/early boot without ghost-firing old defaults).
      if (!typing && pressedCombo) {
        if (pressedCombo === userPreferences.getEffectiveKeybinding('commandPalette')) {
          e.preventDefault();
          this.openCommandPalette().catch(err=>this._showInfoDialog(t('shell.failed'),err.message));
          return;
        }
        if (pressedCombo === userPreferences.getEffectiveKeybinding('preferences')) {
          e.preventDefault();
          this.openPreferences('appearance').catch(err=>this._showInfoDialog(t('shell.failed'),err.message));
          return;
        }
        const openKey = userPreferences.getEffectiveKeybinding('openProject');
        if (openKey && pressedCombo === openKey) {
          e.preventDefault();
          this.openProjectFilePicker?.();
          return;
        }
        const newKey = userPreferences.getEffectiveKeybinding('newProject');
        if (newKey && pressedCombo === newKey) {
          e.preventDefault();
          this.startNewProject?.();
          return;
        }
      }

      // Ctrl/Cmd + Alt + Z: Open Unified Undo History panel
      if ((e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        this.openHistoryPanel().catch(err => this.notify(t('shell.failed') + ' · ' + err.message, 'error'));
        return;
      }

      // Ctrl/Cmd + S: save the project and refresh the local autosave.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (this.exporter) this._saveProject();
        if (typeof this.saveAutosaveNow === 'function') {
          this.saveAutosaveNow().catch(() => {});
        }
        return;
      }

      // Don't trigger shortcuts while typing in inputs, textareas, or editors.
      if (typing || (hasGraphFocus() && !e.ctrlKey && !e.metaKey)) {
        return;
      }

      const key = e.key.toLowerCase();

      // Ctrl/Cmd+F12: Render Animation Studio dialog (standard Blender shortcut)
      if (e.key === 'F12' && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
        e.preventDefault();
        this.openRenderAnimationDialog();
        return;
      }

      // Shift+F12: render the viewport. Bare F12 is reserved by Chrome/Firefox
      // for DevTools and cannot be reliably captured by a web page.
      if (e.key === 'F12' && e.shiftKey) {
        e.preventDefault();
        document.getElementById('btn-render-viewport')?.click();
        return;
      }

      // Edit Mode shortcuts are handled by EditMode.handleKeyDown (engine listener)
      // to avoid double-dispatching the same command.

      const isBrushPaintActive = Boolean(
        this.sculptMode?.isActive ||
        this.paintMode?.isActive ||
        this.rigSystem?.isWeightPaintMode
      );

      // Blender G: Modal Grab / Move
      if (!isBrushPaintActive && key === 'g' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const started = this.modalTransform ? this.modalTransform.start('translate') : false;
        if (!started) document.getElementById('tool-move')?.click();
      }
      // Blender R: Modal Rotate
      else if (!isBrushPaintActive && key === 'r' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const started = this.modalTransform ? this.modalTransform.start('rotate') : false;
        if (!started) document.getElementById('tool-rotate')?.click();
      }
      // Blender S: Modal Scale
      else if (!isBrushPaintActive && key === 's' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const started = this.modalTransform ? this.modalTransform.start('scale') : false;
        if (!started) document.getElementById('tool-scale')?.click();
      }
      // Blender X / Delete, Shift+D, F and Space are handled once by the
      // engine/timeline core to avoid duplicated actions.

      // Ctrl/Cmd + G: Group selection (matches the Edit menu label)
      else if (key === 'g' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        const selected = this.sceneManager.getSelectedObjects();
        if (selected.length > 1) this.sceneManager.groupObjects(selected);
      }
      // Shift + A: Add Object Menu
      else if (key === 'a' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const menuAdd = document.getElementById('menu-add');
        if (menuAdd) {
          menuAdd.classList.toggle('open');
        }
      }
      // Alt + A: Deselect All
      else if (key === 'a' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        this.sceneManager.clearSelection();
      }
      // A: Select All in Object Mode (Edit Mode dispatches its own A)
      else if (key === 'a' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (!this.editMode?.isActive) {
          e.preventDefault();
          const all = this.sceneManager.getSelectableObjects()
            .filter(o => o.parent === this.sceneManager.rootContainer);
          this.sceneManager.setSelection(all);
        }
      }
      // N: Toggle Viewport N-Panel Sidebar (Item / Tool / View)
      else if (key === 'n' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        if (this.modelingSuite) {
          this.modelingSuite.toggleNPanel();
        }
      }
      // T: Toggle Left Toolbar
      else if (key === 't' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const toolbar = document.querySelector('.blender-toolbar');
        if (toolbar) {
          const isHidden = toolbar.style.display === 'none';
          toolbar.style.display = isHidden ? 'flex' : 'none';
        }
      }
      // H: Hide Selected Object
      else if (key === 'h' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const active = this.sceneManager.getActiveObject();
        if (active) this.sceneManager.setVisibility(active, false);
      }
      // Alt + H: Unhide All Objects
      else if (key === 'h' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        this.sceneManager.traverseObjects((obj) => {
          this.sceneManager.setVisibility(obj, true);
        });
      }
      // M: Move selected object(s) to Collection (Blender Object Mode)
      else if (!isBrushPaintActive && !this.editMode?.isActive && key === 'm' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (this.outliner?.openMoveToCollectionMenu()) {
          e.preventDefault();
        }
      }
      // Q: Quick Favorites personal menu (honor user custom keybinding; never ghost-fire if rebound)
      else if (pressedCombo && pressedCombo === userPreferences.getEffectiveKeybinding('quickFavorites')) {
        e.preventDefault();
        this.openQuickFavorites().catch(err=>this._showInfoDialog(t('shell.failed'),err.message));
      }
      // Z: Cycle Viewport Shading Mode (plain only — never swallow Cmd/Ctrl+Z)
      else if (key === 'z' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const modes = ['solid', 'wireframe', 'material', 'rendered'];
        const current = this.currentShadingMode || 'solid';
        const next = modes[(modes.indexOf(current) + 1) % modes.length];
        this.setShadingMode(next);
      }
      // Numpad 1 / 3 / 7: camera presets are handled by the engine core.
      // F3: Quick Operator Search / AI Copilot
      else if (e.key === 'F3') {
        e.preventDefault();
        if (this.aiCopilot) this.aiCopilot.toggle();
      }
      // Ctrl + Space: Toggle AI Copilot (leave Ctrl+Alt+Space for Fullscreen Viewport)
      else if (e.code === 'Space' && e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (this.aiCopilot) this.aiCopilot.toggle();
      }
      // Alt + Shift + V: Toggle Push-To-Talk voice input
      else if (key === 'v' && e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        if (this.aiCopilot) {
          this.aiCopilot._toggleSpeechRecognition();
          if (this.aiCopilot.isListening) this.aiCopilot.show();
        }
      }
    });
  }

  toggleNoShaderMode(forceState, { restoreOnly = false } = {}) {
    const next = forceState !== undefined ? Boolean(forceState) : !this.noShaderModeActive;
    const btn = typeof document !== 'undefined' ? document.getElementById('btn-toggle-no-shader') : null;
    if (next === this.noShaderModeActive && !restoreOnly) {
      if (btn) {
        btn.classList.toggle('active', next);
        btn.setAttribute('aria-pressed', String(next));
      }
      return next;
    }
    this.noShaderModeActive = next;
    const shadowMap = this.engine?.renderer?.shadowMap;
    const pp = this.engine?.rasterRenderer?.postProcessing;
    if (next) {
      this._setMeshFlatLighting(false);
      this.sceneManager?.traverseObjects?.((obj) => this._setMeshWireframeState(obj, false));
      if (shadowMap && this._savedNoShaderShadow === undefined) {
        this._savedNoShaderShadow = shadowMap.enabled;
        shadowMap.enabled = false;
      }
      if (pp && this._savedNoShaderPost === undefined) {
        this._savedNoShaderPost = Boolean(pp.enabled);
        pp.enabled = false;
      }
      if (this.shadingPopover) {
        this.shadingPopover.currentLightingType = 'matcap';
        this.shadingPopover.lightingButtons?.forEach?.((b) => b.classList.toggle('active', b.dataset.type === 'matcap'));
      }
      this.matcapStudio?.toggleMatCapMode(true, 'blender-solid');
      this.currentShadingMode = 'solid';
      if (typeof document !== 'undefined') {
        document.querySelectorAll('.shading-pill-btn[id^="shading-"][data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === 'solid'));
      }
    } else {
      if (!restoreOnly) {
        this.matcapStudio?.toggleMatCapMode(false);
        if (this.shadingPopover) {
          this.shadingPopover.currentLightingType = 'studio';
          this.shadingPopover.lightingButtons?.forEach?.((b) => b.classList.toggle('active', b.dataset.type === 'studio'));
        }
      }
      if (shadowMap && this._savedNoShaderShadow !== undefined) {
        shadowMap.enabled = this._savedNoShaderShadow;
        delete this._savedNoShaderShadow;
      }
      if (pp && this._savedNoShaderPost !== undefined) {
        pp.enabled = this._savedNoShaderPost;
        delete this._savedNoShaderPost;
      }
    }
    if (btn) {
      btn.classList.toggle('active', next);
      btn.setAttribute('aria-pressed', String(next));
    }
    this.sceneManager?.requestRender?.();
    return next;
  }

  setShadingMode(mode) {
    const validModes = ['wireframe', 'solid', 'material', 'rendered'];
    const cleanMode = String(mode).toLowerCase();
    if (!validModes.includes(cleanMode)) return false;
    const shadingPills = document.querySelectorAll('.shading-pill-btn[id^="shading-"][data-mode]');
    shadingPills.forEach(b => {
      if (b.dataset.mode === cleanMode) b.classList.add('active');
      else b.classList.remove('active');
    });
    this.currentShadingMode = cleanMode;
    this._applyShadingMode(cleanMode);
    if (this.engine && typeof this.engine.setViewportShading === 'function') {
      this.engine.setViewportShading(cleanMode);
    }
    return true;
  }

  // =========================================================================
  // AUTOSAVE & CRASH RECOVERY
  // =========================================================================

  _startAutosave() {
    if (!this.exporter || !this.sceneManager) return;
    this._timelineRevision = 0;
    this.projectSession = new ProjectSession(this);
    this.exporter.userImportOptions = () => this.projectSession.openOptions();
    if (this.timelineEngine && typeof this.timelineEngine.on === 'function') {
      const bumpTimeline = () => { this._timelineRevision += 1; };
      // Playback and seeking alone must never create an unsaved edit.
      for (const event of ['tracksChanged', 'keyframeAdded', 'keyframeRemoved', 'clipAttached',
        'actionsChanged', 'nlaChanged', 'driversChanged', 'fpsChanged', 'frameRangeChanged',
        'loopToggled', 'interpolationChanged']) {
        this.timelineEngine.on(event, bumpTimeline);
      }
    }

    this._stopAutosave = startAutosave(options => this.exporter.exportProjectData(options), {
      intervalMs: 20000,
      initialRevision: this.projectSession.revision,
      getRevision: () => this.projectSession.revision,
    });

    beginAutosaveSession()
      .then((sessionInfo) => this._offerDraftRestore(sessionInfo))
      .catch(() => this._offerDraftRestore(null));
  }

  /**
   * Persists a project snapshot immediately.
   * @returns {Promise<number>} serialized size in bytes
   */
  async saveAutosaveNow() {
    if (!this.exporter) return 0;
    if (!await saveDraft(options => this.exporter.exportProjectData(options))) return 0;
    const cps = await listCheckpoints();
    return cps?.[0]?.diskBytes || cps?.[0]?.rawBytes || 0;
  }

  async loadAutosaveDraft() {
    return loadDraft();
  }

  async clearAutosaveDraft() {
    return clearDraft();
  }

  async _offerDraftRestore(sessionInfo = null) {
    let draft = null;
    let checkpoints = [];
    try {
      draft = await loadDraft({ hydrate: false });
      checkpoints = await listCheckpoints();
    } catch (_) {
      return;
    }
    if (!draft || !draft.json || document.getElementById('autosave-restore-banner')) return;

    const crashDetected = Boolean(draft.crashDetected || sessionInfo?.crashDetected);
    const banner = document.createElement('div');
    banner.id = 'autosave-restore-banner';
    // Top-centre, over the viewport: keeps the Inspector's editable fields
    // (bottom-right) reachable while the prompt is on screen.
    banner.style.cssText = 'position:fixed;left:50%;top:84px;transform:translateX(-50%);z-index:90;background:#1f1f1f;' +
      `border:1px solid ${crashDetected ? '#d97706' : '#3d3d3d'};border-radius:8px;padding:10px 12px;max-width:380px;` +
      'font:12px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#ddd;' +
      'box-shadow:0 10px 30px rgba(0,0,0,.5)';
    const when = new Date(draft.savedAt || Date.now()).toLocaleString();
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:600;color:#fff;margin-bottom:4px';
    title.textContent = crashDetected ? 'Crash Recovery (Unclean Exit)' : 'Autosaved Draft';
    const detail = document.createElement('div');
    detail.style.cssText = 'color:#aaa;margin-bottom:8px';
    const backendTag = draft.dehydrated
      ? ` · ${(draft.storageBackend || 'blob').toUpperCase()} (${(draft.blobRefs || []).length} blobs)`
      : '';
    detail.textContent = `Saved at ${when}${backendTag}. Restore?`;

    let selectEl = null;
    if (Array.isArray(checkpoints) && checkpoints.length > 1) {
      selectEl = document.createElement('select');
      selectEl.id = 'autosave-checkpoint-select';
      selectEl.style.cssText = 'display:block;width:100%;margin-bottom:8px;background:#2a2a2a;color:#eee;border:1px solid #444;border-radius:4px;padding:3px 6px;font-size:11px;';
      checkpoints.forEach((cp, idx) => {
        const opt = document.createElement('option');
        opt.value = cp.id;
        const cpTime = new Date(cp.savedAt || Date.now()).toLocaleTimeString();
        const actualBytes = Number(cp.diskBytes || cp.rawBytes || 0);
        const sizeLabel = actualBytes > 0
          ? (actualBytes >= 1024 * 1024
            ? `${(actualBytes / (1024 * 1024)).toFixed(2)} MB`
            : `${(actualBytes / 1024).toFixed(1)} KB`)
          : 'draft';
        opt.textContent = `${idx === 0 ? 'Latest' : `Checkpoint #${idx + 1}`} — ${cpTime} (${sizeLabel})`;
        selectEl.appendChild(opt);
      });
    }

    const restore = document.createElement('button');
    restore.textContent = 'Restore';
    restore.style.cssText = 'margin-right:8px;padding:3px 10px;cursor:pointer';
    const dismiss = document.createElement('button');
    dismiss.textContent = 'Dismiss';
    dismiss.style.cssText = 'padding:3px 10px;cursor:pointer';

    restore.onclick = async () => {
      try {
        const options = this.projectSession.openOptions(true);
        let jsonToLoad = null;
        if (selectEl && selectEl.selectedIndex > 0) {
          const chosen = await loadCheckpoint(selectEl.value);
          if (chosen?.json) jsonToLoad = chosen.json;
        }
        if (!jsonToLoad) {
          const hydrated = draft.dehydrated ? await loadDraft({ hydrate: true }) : draft;
          jsonToLoad = hydrated?.json || draft.json;
        }
        const file = new File([jsonToLoad], 'autosave.blend.json', { type: 'application/json' });
        const result = await this.exporter.importProjectJSON(file, options);
        if (result?.cancelled) return;
        if (!result?.success) throw new Error(getLang() === 'vi' ? 'Bản nháp không hợp lệ.' : 'Invalid draft.');
        await clearDraft();
      } catch (error) {
        this._showInfoDialog(getLang() === 'vi' ? 'Không thể khôi phục bản nháp' : 'Could not restore draft', error.message);
        return;
      }
      banner.remove();
    };
    dismiss.onclick = async () => {
      await clearDraft();
      banner.remove();
    };

    banner.appendChild(title);
    banner.appendChild(detail);
    if (selectEl) banner.appendChild(selectEl);
    banner.appendChild(restore);
    banner.appendChild(dismiss);
    document.body.appendChild(banner);
  }

  // =========================================================================
  // REAL-TIME STATS TRACKER
  // =========================================================================
  _bindSceneStats() {
    const statFps = document.getElementById('stat-fps');
    const statMs = document.getElementById('stat-ms');

    this.viewportStats = new ViewportStatsController(this, {
      onAfterUpdate: () => {
        if (!this.budgetHud) this.budgetHud = new ViewportBudgetHUD(this);
        else this.budgetHud.refresh();
      },
    });
    window.viewportStats = this.viewportStats;

    // Count intervals in a continuous render loop. A long frame during
    // navigation is real work, while the first draw after idle has no rate.
    let frames = 0, elapsed = 0;
    this.engine?.onAfterRender?.(() => {
      const dt = this.engine.frameIntervalMs;
      if (!dt) {
        frames = elapsed = 0;
        return;
      }
      elapsed += dt;
      frames++;
      if (elapsed < 350) return;
      const mean = elapsed / frames;
      if (statFps) statFps.textContent = String(Math.round(1000 / mean));
      if (statMs) statMs.textContent = mean.toFixed(1) + 'ms';
      frames = elapsed = 0;
    });
  }
}

// Bootstrap
function bootstrap() {
  if (!window.app) {
    try {
      window.app = new BlenderApp();
    } catch (e) {
      console.error('[BlenderApp Bootstrap Error]:', e);
    }
  }
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', bootstrap);
} else {
  bootstrap();
}


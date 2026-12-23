/**
 * Web Blender Studio - AI 3D Copilot Engine & Chat Interface 2.0
 * File: js/ai/ai-copilot.js
 * 
 * Version 2.0 Features:
 * - Multi-turn Conversational 3D Editing (Ghi nhớ ngữ cảnh hội thoại nhiều lượt):
 *   Remembers previously created models (e.g. house, car, castle, pool, robot).
 *   Distinguishes between "Create New Scene" vs "Add / Modify / Transform Existing Model":
 *   - "thêm một hồ bơi trước nhà" -> Adds modern pool without clearing existing house.
 *   - "làm mái nhà màu xanh dương" -> Modifies roof material color to blue.
 *   - "thêm 3 cây thông bên trái" -> Adds 3 trees on the left side of the house.
 *   - "xoay ngôi nhà 45 độ" -> Rotates the target model 45 degrees around Y-axis.
 *   - "phóng to nó gấp đôi" -> Scales target model by 2x.
 *   - "thu nhỏ một nửa", "di chuyển sang phải 5m", "đổi màu tường thành trắng", etc.
 * - Expanded High-End 3D Model Library with 8 Premium Domains:
 *   1. Xe hơi thể thao / Siêu xe viễn tưởng 3D (Sports Car / Sci-Fi Supercar)
 *   2. Lâu đài trung cổ / Pháo đài đá (Medieval Stone Castle / Fortress)
 *   3. Phi thuyền thám hiểm không gian (Deep Space Exploration Spaceship)
 *   4. Hồ bơi biệt thự hiện đại (Modern Luxury Villa Swimming Pool)
 *   5. Cây cầu treo nghệ thuật (Artistic Suspension Bridge)
 *   6. Nội thất phòng khách sang trọng (Modern Living Room Interior)
 *   7. Vòng năng lượng Cổng dịch chuyển Portal Stargate (Stargate Sci-Fi Portal)
 *   8. Cối xay gió cổ điển (Classic Dutch Windmill with real-time rotating sails)
 * - Web Speech API Integration:
 *   Microphone button 🎙️ supporting Vietnamese speech recognition ('vi-VN').
 *   Real-time voice-to-text transcript typing into textarea.
 * - Dual Engine: High-speed Offline Procedural NLP Parser + Optional Online Cloud LLM (Gemini 2.5 Flash / OpenAI GPT-4o).
 * - Blender 4.x-themed floating chat window, quick prompt chips, history log, code preview, and live execution.
 */

import { studio } from '../scripting/rapid-api.js';
import { prefabLibrary } from '../scripting/prefab-library.js';
import { buildSceneDigest, formatSceneDigestForPrompt, fitLinesToBudget, stripThinkingTags } from './scene-digest.js';
import { extractSceneGraphSnapshot } from '../core/scene-intelligence.js';
import { analyzeSceneSpatialGraph } from '../core/scene-spatial-analysis.js';
import { escapeHtml } from '../core/escape-html.js';
import { undoAgentTurnTrace } from './agent-orchestrator.js';
import { createRegistryToolExecutor } from './registry-tool-executor.js';
import { computeSceneQualityScorecard, computeSceneQualityScorecardSync, formatScorecardForPrompt } from './scene-quality-scorecard.js';
import { evaluateCorrectionDelta } from './scene-correction-evaluator.js';
import { runBoundedSelfCorrection, withCorrectionDeadline } from './scene-self-correction.js';
import { createSceneComparisonStore } from './scene-comparison-store.js';
import { createComparisonCardElement, shouldRenderComparisonCard } from './scene-comparison-card.js';
import { bindSceneRevision } from './agent-observation.js';
import { captureMultiViewObservation, mapReferenceRoleToView } from './scene-observation-capture.js';
import {
  AI_PROVIDER_CATALOG,
  LEGACY_STORAGE_KEYS,
  SETTINGS_SECRET_FIELDS,
  canManagedCrossProviderFailover,
  executeAuthorizedAiFetch,
  getProviderModels,
  getRealtimeModels,
  modelSupportsVision,
  normalizeClientModel,
  normalizeClientProvider,
  parseClientErrorMetadata,
  redactSecrets,
  resolveTrustedAiApiUrl,
} from './provider-config.js';
import {
  scanGeneratedCode,
  describeViolations
} from './copilot-guard.js';
import { CopilotRuntime } from './copilot-runtime.js';
import { createImageObject, loadImageTexture } from '../core/image-objects.js';
import {
  ATTACHMENT_ROLES,
  ATTACHMENT_ROLE_META,
  MAX_USER_ATTACHMENTS_PER_TURN,
  TARGET_TURN_IMAGES_BYTES,
  alignForAttachmentRole,
  normalizeAttachmentRole,
  validateChatMessageImages,
  validateImageDataUrl,
  validateSerializedChatBody,
} from './ai-image-policy.js';
import { createMultimodalIntakeController, normalizeImageFile } from './multimodal-intake.js';
import {
  captureActiveViewportImage,
  extractSceneReferenceImage,
  listSceneReferencePlanes,
} from './multimodal-viewport-capture.js';
import { composeAnnotatedImage, decodeDataUrlToImage } from './multimodal-annotation.js';
import { openAnnotationOverlay } from './annotation-overlay.js';
import { getSharedVoiceCoordinator, routeVoiceUtterance } from './voice-wake-router.js';
import { LiveVoiceCoordinator } from './voice/voice-coordinator.js';
import { createVoiceControlsUI } from './voice/voice-controls.js';
import {
  selectCopilotSkills,
  formatCopilotSkillsWithReport,
  getCopilotSkillCatalog,
  resolveCopilotSkillId,
} from './copilot-skills.js';
import { parseOpenAiSseStream } from './sse-stream-parser.js';
import { createBridgeStreamTransport, validateNonStreamJsonResponse } from './bridge-stream-transport.js';
import {
  createPendingUserTurn,
  commitCompletedTurn,
  buildOpenAIMessageList,
} from './conversation-turns.js';
import { createTurnEpochController } from './turn-epoch-controller.js';
import { resolveCopilotExecutionPolicy } from './execution-policy.js';
import {
  LOCAL_LOOPBACK_PRESETS,
  resolveLoopbackPreset,
  probeLocalCompanion,
  callLocalCompanionChat,
} from './local-loopback-adapter.js';
import {
  AI_ROUTING_MODES,
  normalizeRoutingMode,
  resolveRouteDecision,
  canFallbackLocalToCloud,
} from './hybrid-router.js';
import { iconSvg } from '../ui/icons.js';

const ALLOWED_COPILOT_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

export class AICopilot {
  constructor(options = {}) {
    this.container = options.container || (typeof document !== 'undefined' ? document.body : null);
    this.studio = options.studio || (typeof window !== 'undefined' ? window.studio : null);
    
    // State
    this.history = [];
    this.isGenerating = false;
    this.isMinimized = false;
    this.isVisible = false;
    this.panel = null;
    this.fabBtn = null;
    this.micBtn = null;
    this.wakeBtn = null;
    this.imgBtn = null;
    this.fileInput = null;
    this.attachmentsTray = null;
    this.attachedImages = [];
    this._pendingAttachmentCount = 0;
    this._lastAttachmentError = null;
    this._lastPlacementError = null;
    this._lastHeroImages = [];
    this._lastHeroPrompt = '';
    this._lastHeroSceneEpoch = null;
    this._conversationEpoch = 0;
    this._activeTurnHasImages = false;
    this._activeAnnotationOverlay = null;
    this._disposed = false;
    this._intake = createMultimodalIntakeController({
      maxAttachments: MAX_USER_ATTACHMENTS_PER_TURN,
      targetBytes: TARGET_TURN_IMAGES_BYTES,
      composeAnnotationsFn: async ({ baseItem, annotations, maxDataUrlBytes }) => {
        const img = await decodeDataUrlToImage(baseItem.dataUrl);
        return composeAnnotatedImage(img, annotations, {
          name: baseItem.name,
          role: baseItem.role,
          source: baseItem.source || 'upload',
          maxDim: 1280,
          maxDataUrlBytes,
          existingId: baseItem.id,
          extraMeta: {
            ...(baseItem.camera ? { camera: baseItem.camera } : {}),
            ...(baseItem.sceneObjectId ? { sceneObjectId: baseItem.sceneObjectId } : {}),
          },
        });
      },
      onRoleError: (error) => {
        this._lastAttachmentError = error;
        if (this.messageList) this._addBotMessage('⚠️ ' + error.message);
      },
      onChange: ({ items, pendingCount }) => {
        this.attachedImages = items;
        this._pendingAttachmentCount = pendingCount;
        this.voiceControls?.validateShareSource?.();
        this._renderAttachmentsTray();
      },
    });
    this._lastExecutionError = null;
    this._voicePromptActive = false;
    this.pinnedSkills = new Set();
    this.lastActiveSkills = [];

    // Multi-turn Conversational Context State (Copilot 2.0)
    this.conversationContext = {
      lastModelType: null,      // 'house' | 'car' | 'castle' | 'spaceship' | 'pool' | 'bridge' | 'livingroom' | 'portal' | 'windmill' | 'robot' | 'city'
      lastModelName: null,      // e.g. 'ModernHouse', 'Supercar_Group', 'Castle_Group'
      lastModelGroup: null,     // Three.js Group or mesh reference name
      createdObjects: [],       // Array of object names created across turns
      sceneState: {
        hasHouse: false,
        hasPool: false,
        hasCar: false,
        hasCastle: false,
        hasSpaceship: false,
        hasBridge: false,
        hasLivingRoom: false,
        hasPortal: false,
        hasWindmill: false,
        hasTrees: false,
        treeCount: 0
      },
      turns: []                 // Multi-turn transcript: array of { role, text, code, timestamp }
    };

    // Web Speech API State
    this.recognition = null;
    this.isListening = false;
    this._originalPlaceholder = '';

    // Settings (persisted as UI preferences in localStorage — keys never stored client-side)
    this.settings = {
      provider: AI_PROVIDER_CATALOG.defaultProvider, // 'gemini' | 'openai' | 'anthropic' | 'custom'
      geminiModel: AI_PROVIDER_CATALOG.providers.gemini.defaultModel,
      openAiModel: AI_PROVIDER_CATALOG.providers.openai.defaultModel,
      anthropicModel: AI_PROVIDER_CATALOG.providers.anthropic.defaultModel,
      customModel: '',
      allowAutoFailover: false,
      aiRoutingMode: AI_ROUTING_MODES.CLOUD_ONLY,
      localAiEnabled: false,
      localAiPreset: 'ollama_127',
      localAiModel: '',
      allowHybridCloudFallback: false,
      voiceLang: 'vi-VN',
      voiceLiveModel: 'gemini-4-live',
      voiceName: 'Kore',
      autoRunCode: true,
      humanConstructionMode: true,
      visualCritique: true,
      constructionSpeed: 130
    };

    // Server-side provider availability state (never key material itself)
    this.serverCapabilities = { gemini: false, openai: false, anthropic: false, custom: false };
    this._serverCustomModels = [];
    this._userSelectionVersion = 0;
    this._hasPersistedProvider = false;
    this._byokEpoch = 0;
    this._byokMemCache = new Map();
    this._activeTurnPlan = null;
    this._turnController = createTurnEpochController();
    this._observationEpoch = 0;
    this._activeObservationControllers = new Set();
    this._lastObservationSummary = null;
    this._localModelCatalog = new Map(); // preset → model id → metadata
    this._localProbeStatus = { ok: false, state: 'idle', message: '', models: [] };

    this._loadSettings();

    if (typeof document !== 'undefined') {
      const initUI = () => {
        if (!this.container) this.container = document.body;
        if (this.container && !this.panel) {
          this._injectStyles();
          this._createDOM();
          this._bindEvents();
          this._initSpeechRecognition();
          this._initLiveVoice();
          this._addBotMessage(
            `Chào bạn! **Hunger AI Copilot** có thể giải thích cảnh 3D và trả lời câu hỏi về vật liệu, ánh sáng hoặc dựng hình.\n\n` +
            `Thử hỏi *“Trong cảnh đang có những gì?”* hoặc *“Làm sao để giảm độ bóng của vật liệu?”* Bật Cloud để chỉnh sửa cảnh, dùng ảnh và giọng nói.`,
            null
          );
        }
      };

      if (!document.body || document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initUI);
      } else {
        initUI();
      }
    }
  }

  _normalizeProviderAndModels() {
    this.settings.provider = normalizeClientProvider(this.settings.provider, this.serverCapabilities);
    this.settings.geminiModel = normalizeClientModel('gemini', this.settings.geminiModel);
    this.settings.openAiModel = normalizeClientModel('openai', this.settings.openAiModel);
    this.settings.anthropicModel = normalizeClientModel('anthropic', this.settings.anthropicModel);
    this.settings.customModel = normalizeClientModel('custom', this.settings.customModel, this._serverCustomModels);
    this.settings.allowAutoFailover = this.settings.allowAutoFailover === true;
  }

  _syncServerModelsToDom() {
    if (!this.panel) return;
    const populateSelect = (selector, models) => {
      const selectEl = this.panel.querySelector(selector);
      if (!selectEl || !Array.isArray(models)) return;
      const existing = new Set([...(selectEl.options || [])].map((o) => o.value));
      for (const m of models) {
        const id = typeof m === 'string' ? m.trim() : String(m?.id || '').trim();
        if (!id || existing.has(id)) continue;
        const opt = typeof document !== 'undefined' && document.createElement ? document.createElement('option') : null;
        if (!opt) continue;
        opt.value = id;
        opt.textContent = m?.vision === false ? `${id} (Text only)` : id;
        if (opt.style) opt.style.color = '#fff';
        selectEl.appendChild(opt);
        existing.add(id);
      }
    };
    populateSelect('#settings-gemini-model', getProviderModels('gemini'));
    populateSelect('#settings-openai-model', getProviderModels('openai'));
    populateSelect('#settings-anthropic-model', getProviderModels('anthropic'));
    populateSelect('#settings-custom-model', this._serverCustomModels);
    const selProvider = this.panel.querySelector('#settings-provider');
    if (selProvider && Array.isArray(selProvider.options)) {
      const customOpt = selProvider.options.find((o) => o.value === 'custom');
      if (customOpt) {
        customOpt.disabled = !this.serverCapabilities?.custom;
        customOpt.hidden = !this.serverCapabilities?.custom;
      }
    }
  }

  // =========================================================================
  // SETTINGS & STORAGE
  // =========================================================================

  _applyServerConfig(cfg, capturedVersion = 0) {
    if (!cfg || typeof cfg !== 'object') return;
    const providers = cfg.providers && typeof cfg.providers === 'object' ? cfg.providers : null;
    this.serverCapabilities = {
      ...(providers?.gemini?.realtime !== undefined
        ? { providers: { gemini: { realtime: providers.gemini.realtime } } } : {}),
      gemini: Boolean(providers ? providers.gemini?.serverKeysAvailable : cfg.geminiConfigured),
      openai: Boolean(providers ? providers.openai?.serverKeysAvailable : cfg.openAiConfigured),
      anthropic: Boolean(providers ? providers.anthropic?.serverKeysAvailable : cfg.anthropicConfigured),
      custom: Boolean(providers ? providers.custom?.available : cfg.customConfigured),
    };
    if (this.liveVoiceCoordinator?.isActive) this.liveVoiceCoordinator.refreshShareCapability();
    this._serverCustomModels = Array.isArray(providers?.custom?.models) ? providers.custom.models : [];

    const userLocked = (this._userSelectionVersion || 0) !== capturedVersion
      || this._hasPersistedProvider;
    const customLost = this.settings.provider === 'custom' && !this.serverCapabilities.custom;

    if (!userLocked || customLost) {
      if (cfg.geminiModel) this.settings.geminiModel = cfg.geminiModel;
      if (cfg.openAiModel) this.settings.openAiModel = cfg.openAiModel;
      if (cfg.anthropicModel) this.settings.anthropicModel = cfg.anthropicModel;
      if (cfg.customModel) this.settings.customModel = cfg.customModel;
      if (cfg.provider && cfg.provider !== 'offline') {
        this.settings.provider = normalizeClientProvider(cfg.provider, this.serverCapabilities);
      }
    }
    this._normalizeProviderAndModels();
    this._syncServerModelsToDom();
    if (this.badge) this._updateBadge();
  }

  _loadSettings() {
    try {
      this._hasPersistedProvider = false;
      if (typeof localStorage !== 'undefined') {
        const savedRaw = localStorage.getItem('blender_ai_copilot_settings');
        if (savedRaw) {
          try {
            const saved = JSON.parse(savedRaw);
            if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
              let hadSecretsOrLegacy = false;
              for (const k of SETTINGS_SECRET_FIELDS) {
                if (k in saved) {
                  delete saved[k];
                  hadSecretsOrLegacy = true;
                }
              }
              if (typeof saved.provider === 'string' && ['gemini', 'openai', 'anthropic', 'custom'].includes(saved.provider.trim().toLowerCase())) {
                this._hasPersistedProvider = true;
              } else if ('provider' in saved) {
                hadSecretsOrLegacy = true;
              }
              const hadAllowFailover = saved.allowAutoFailover === true;
              const hadHybridFallback = saved.allowHybridCloudFallback === true;
              const hadLocalEnabled = saved.localAiEnabled === true;
              this.settings = {
                ...this.settings,
                ...saved,
                allowAutoFailover: hadAllowFailover,
                allowHybridCloudFallback: hadHybridFallback,
                localAiEnabled: hadLocalEnabled,
                aiRoutingMode: normalizeRoutingMode(saved.aiRoutingMode),
                localAiPreset: resolveLoopbackPreset(saved.localAiPreset)?.id || 'ollama_127',
                localAiModel: typeof saved.localAiModel === 'string' ? saved.localAiModel.trim().slice(0, 160) : '',
              };
              if (hadSecretsOrLegacy) {
                this._normalizeProviderAndModels();
                try {
                  const clean = { ...this.settings };
                  for (const k of SETTINGS_SECRET_FIELDS) delete clean[k];
                  localStorage.setItem('blender_ai_copilot_settings', JSON.stringify(clean));
                } catch (_) {}
              }
            }
          } catch (_) {
            // Preserve corrupt raw storage untouched; fall back safely to defaults.
          }
        }
        // Idempotent cleanup of all legacy plaintext key names (never transfer across providers).
        for (const k of LEGACY_STORAGE_KEYS) {
          try { localStorage.removeItem(k); } catch (_) {}
        }
      }
      if (typeof sessionStorage !== 'undefined') {
        for (const k of LEGACY_STORAGE_KEYS) {
          try { sessionStorage.removeItem(k); } catch (_) {}
        }
      }

      // URL query parameters must never override saved provider/model or authorize BYOK/billing routes.
      this._normalizeProviderAndModels();

      // The backend tells us which providers are configured; defer off initial critical boot path.
      if (typeof fetch === 'function') {
        const capturedVersion = this._userSelectionVersion || 0;
        const loadServerCfg = () => {
          if (this.isLocalOnlyMode()) return;
          fetch('/api/config')
            .then(res => res.ok ? res.json() : null)
            .then(cfg => this._applyServerConfig(cfg, capturedVersion))
            .catch(() => {});
        };
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(loadServerCfg, { timeout: 2500 });
        } else {
          setTimeout(loadServerCfg, 1500);
        }
      }
    } catch (e) {
      console.warn('[AICopilot] Failed to load settings:', e);
    }
  }

  _saveSettings() {
    try {
      this._normalizeProviderAndModels();
      if (typeof localStorage !== 'undefined') {
        const safe = { ...this.settings };
        for (const k of SETTINGS_SECRET_FIELDS) delete safe[k];
        localStorage.setItem('blender_ai_copilot_settings', JSON.stringify(safe));
      }
      if (!this.isLocalOnlyMode() && typeof fetch === 'function') {
        const payload = {
          provider: this.settings.provider,
          geminiModel: this.settings.geminiModel,
          openAiModel: this.settings.openAiModel,
          customModel: this.settings.customModel,
        };
        fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }).catch(() => {});
      }
    } catch (e) {
      console.warn('[AICopilot] Failed to save settings:', e);
    }
  }

  // =========================================================================
  // DOM CREATION & STYLING
  // =========================================================================

  _injectStyles() {
    if (document.getElementById('blender-copilot-styles')) return;

    const style = document.createElement('style');
    style.id = 'blender-copilot-styles';
    style.textContent = `
      /* AI Copilot 2.0 Floating Window */
      .blender-copilot-panel {
        position: fixed;
        bottom: 50px;
        left: 60px;
        right: auto;
        width: 440px;
        max-width: calc(100vw - 48px);
        height: 580px;
        max-height: calc(100vh - 120px);
        background-color: #242424;
        border: 1px solid #444444;
        border-radius: 8px;
        box-shadow: 0 16px 40px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.05);
        display: flex;
        flex-direction: column;
        z-index: 10000;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
        color: #e0e0e0;
        overflow: hidden;
        transition: transform 0.2s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease;
      }

      .blender-copilot-panel.minimized {
        height: 44px;
        overflow: hidden;
      }

      .blender-copilot-panel.hidden {
        display: none !important;
      }

      /* Header */
      .copilot-header {
        height: 44px;
        flex-shrink: 0;
        background: linear-gradient(180deg, #2f2f2f 0%, #282828 100%);
        border-bottom: 1px solid #3c3c3c;
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 12px;
        cursor: grab;
        user-select: none;
      }

      .copilot-title-group {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        flex: 1;
        overflow: hidden;
      }

      .copilot-logo {
        width: 22px;
        height: 22px;
        flex-shrink: 0;
        border-radius: 5px;
        background: linear-gradient(135deg, #e67e22, #d35400);
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 13px;
        color: white;
        box-shadow: 0 2px 6px rgba(230, 126, 34, 0.4);
      }

      .copilot-title {
        font-size: 13px;
        font-weight: 600;
        color: #f1f2f6;
        white-space: nowrap;
        flex-shrink: 0;
      }

      .copilot-provider-badge {
        font-size: 10px;
        padding: 2px 6px;
        border-radius: 4px;
        font-weight: 500;
        background-color: #383838;
        color: #00cec9;
        border: 1px solid rgba(0, 206, 201, 0.3);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 145px;
      }

      .copilot-provider-badge.cloud {
        color: #a29bfe;
        border-color: rgba(162, 155, 254, 0.3);
      }

      .copilot-context-pill {
        font-size: 9.5px;
        padding: 2px 6px;
        border-radius: 10px;
        background: rgba(230, 126, 34, 0.2);
        color: #f39c12;
        border: 1px solid rgba(230, 126, 34, 0.4);
        display: inline-flex;
        align-items: center;
        gap: 3px;
      }

      .copilot-actions {
        display: flex;
        align-items: center;
        gap: 4px;
      }

      .copilot-btn-icon {
        width: 26px;
        height: 26px;
        background: transparent;
        border: none;
        color: #999;
        border-radius: 4px;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition: all 0.15s ease;
      }

      .copilot-btn-icon:hover {
        background-color: #3e3e3e;
        color: #fff;
      }

      /* Quick Prompts Bar */
      .copilot-quick-prompts {
        display: flex;
        gap: 6px;
        padding: 8px 12px;
        overflow-x: auto;
        background-color: #1c1c1c;
        border-bottom: 1px solid #333333;
        scrollbar-width: thin;
        scrollbar-color: #444 #1c1c1c;
        flex-shrink: 0;
      }

      .quick-chip {
        white-space: nowrap;
        background-color: #2b2b2b;
        color: #b2bec3;
        font-size: 11px;
        padding: 4px 10px;
        border-radius: 12px;
        border: 1px solid #3c3c3c;
        cursor: pointer;
        transition: all 0.15s ease;
        flex-shrink: 0;
      }

      .quick-chip:hover {
        background-color: #3d3d3d;
        color: #fff;
        border-color: #e67e22;
        transform: translateY(-1px);
      }

      .quick-chip.chip-edit {
        border-color: rgba(0, 206, 201, 0.5);
        color: #81ecec;
      }

      .quick-chip.chip-edit:hover {
        background-color: #006266;
        color: #fff;
      }

      /* Chat Messages Scrollview */
      .copilot-messages {
        flex: 1 1 0px;
        min-height: 0;
        overflow-y: auto;
        padding: 12px;
        display: flex;
        flex-direction: column;
        gap: 12px;
        background-color: #1e1e1e;
      }

      .copilot-msg {
        display: flex;
        flex-direction: column;
        max-width: 90%;
        animation: copilotFadeIn 0.2s ease;
      }

      @keyframes copilotFadeIn {
        from { opacity: 0; transform: translateY(6px); }
        to { opacity: 1; transform: translateY(0); }
      }

      .copilot-msg.user {
        align-self: flex-end;
      }

      .copilot-msg.bot {
        align-self: flex-start;
      }

      .copilot-msg-bubble {
        padding: 10px 14px;
        border-radius: 8px;
        font-size: 12.5px;
        line-height: 1.5;
        word-break: break-word;
      }

      .copilot-msg.user .copilot-msg-bubble {
        background-color: #1e3799;
        color: #ffffff;
        border-bottom-right-radius: 2px;
      }

      .copilot-msg.bot .copilot-msg-bubble {
        background-color: #2c2c2c;
        color: #dfe6e9;
        border: 1px solid #3a3a3a;
        border-bottom-left-radius: 2px;
      }

      .copilot-msg-bubble blockquote {
        margin: 6px 0;
        padding: 6px 10px;
        border-left: 3px solid #54a0ff;
        background-color: rgba(255, 255, 255, 0.06);
        color: #e2e8f0;
        border-radius: 0 4px 4px 0;
        font-size: 12px;
      }

      /* Code Block in Bot Message */
      .copilot-code-block {
        margin-top: 8px;
        background-color: #141414;
        border: 1px solid #333333;
        border-radius: 6px;
        overflow: hidden;
      }

      .copilot-code-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 4px 8px;
        background-color: #1a1a1a;
        border-bottom: 1px solid #2a2a2a;
        font-size: 10px;
        color: #888888;
        font-family: monospace;
      }

      .copilot-code-actions {
        display: flex;
        gap: 4px;
      }

      .copilot-code-btn {
        background: transparent;
        border: 1px solid #3a3a3a;
        border-radius: 3px;
        color: #aaa;
        font-size: 10px;
        padding: 2px 6px;
        cursor: pointer;
        transition: all 0.15s;
      }

      .copilot-code-btn:hover {
        background: #333;
        color: #fff;
      }

      .copilot-code-btn.run-btn {
        background: #27ae60;
        color: white;
        border-color: #2ecc71;
      }

      .copilot-code-btn.run-btn:hover {
        background: #2ecc71;
      }

      .copilot-code-pre {
        margin: 0;
        padding: 8px;
        font-family: "JetBrains Mono", Consolas, monospace;
        font-size: 11px;
        color: #00d2d3;
        overflow-x: auto;
        max-height: 180px;
      }

      /* Shimmer Thinking Indicator */
      .copilot-thinking {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 8px 12px;
        color: #888;
        font-size: 12px;
        font-style: italic;
      }

      .thinking-dot {
        width: 6px;
        height: 6px;
        background-color: #e67e22;
        border-radius: 50%;
        animation: pulseDot 1.4s infinite ease-in-out both;
      }

      .thinking-dot:nth-child(1) { animation-delay: -0.32s; }
      .thinking-dot:nth-child(2) { animation-delay: -0.16s; }

      @keyframes pulseDot {
        0%, 80%, 100% { transform: scale(0); opacity: 0.3; }
        40% { transform: scale(1); opacity: 1; }
      }

      /* Input Bar */
      .copilot-input-area {
        padding: 8px 12px;
        background-color: #242424;
        border-top: 1px solid #333333;
        display: flex;
        gap: 8px;
        align-items: center;
        flex-shrink: 0;
      }

      .copilot-textarea {
        flex: 1;
        background-color: #181818;
        border: 1px solid #3a3a3a;
        border-radius: 6px;
        padding: 8px 10px;
        color: #ffffff;
        font-family: inherit;
        font-size: 12px;
        resize: none;
        height: 36px;
        min-height: 36px;
        max-height: 90px;
        line-height: 18px;
        box-sizing: border-box;
        outline: none;
        transition: border-color 0.2s;
      }

      .copilot-textarea:focus {
        border-color: #e67e22;
      }

      /* Image Upload & Attachment Tray */
      .copilot-img-btn {
        width: 34px;
        height: 34px;
        background-color: #2b2b2b;
        border: 1px solid #3e3e3e;
        border-radius: 6px;
        color: #e0e0e0;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 15px;
        transition: all 0.2s ease;
        flex-shrink: 0;
      }

      .copilot-img-btn:hover {
        background-color: #3d3d3d;
        border-color: #3498db;
        color: #fff;
        transform: scale(1.04);
      }

      .copilot-attachments-tray {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        padding: 6px 10px;
        background-color: #1a1a1a;
        border-top: 1px solid #333;
        overflow-y: auto;
        overflow-x: hidden;
        flex-shrink: 0;
        max-height: 76px;
      }

      .copilot-tray-budget {
        font-size: 10px;
        color: #9ca3af;
        background: #23272e;
        border: 1px solid #374151;
        border-radius: 4px;
        padding: 2px 6px;
        white-space: nowrap;
      }

      .copilot-tray-budget.over-budget {
        color: #fca5a5;
        border-color: #991b1b;
        background: #2b1818;
      }

      .copilot-thumb-role {
        background: #1f242c;
        color: #cbd5e1;
        border: 1px solid #3f4756;
        border-radius: 4px;
        font-size: 10px;
        padding: 1px 4px;
        max-width: 108px;
        cursor: pointer;
      }

      .copilot-thumb-meta {
        font-size: 10px;
        color: #94a3b8;
        white-space: nowrap;
      }

      .copilot-sceneref-menu {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        padding: 5px 10px;
        background: #181c22;
        border-top: 1px solid #334155;
        font-size: 11px;
      }

      .copilot-sceneref-option {
        background: #262f3d;
        color: #e2e8f0;
        border: 1px solid #475569;
        border-radius: 4px;
        padding: 2px 7px;
        font-size: 11px;
        cursor: pointer;
      }

      .copilot-sceneref-option:hover {
        border-color: #38bdf8;
        color: #fff;
      }

      .copilot-img-chip {
        display: flex;
        align-items: center;
        gap: 6px;
        background: #282828;
        border: 1px solid #444;
        border-radius: 6px;
        padding: 3px 8px 3px 4px;
        font-size: 11px;
        color: #ddd;
        position: relative;
        flex-shrink: 0;
      }

      .copilot-thumb-img {
        width: 28px;
        height: 28px;
        object-fit: cover;
        border-radius: 4px;
        border: 1px solid #555;
      }

      .copilot-thumb-name {
        max-width: 90px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .copilot-thumb-annotate {
        background: #2f3742;
        border: 1px solid #475569;
        color: #f8fafc;
        height: 18px;
        padding: 0 5px;
        border-radius: 4px;
        cursor: pointer;
        font-size: 10px;
        display: inline-flex;
        align-items: center;
        gap: 2px;
      }

      .copilot-thumb-annotate:hover {
        background: #f59e0b;
        border-color: #f59e0b;
        color: #0f172a;
      }

      .copilot-thumb-remove {
        background: #444;
        border: none;
        color: #fff;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        font-size: 10px;
        margin-left: 2px;
      }

      .copilot-thumb-remove:hover {
        background: #e74c3c;
      }

      .copilot-dropzone-active {
        border: 2px dashed #3498db !important;
        background-color: rgba(52, 152, 219, 0.08) !important;
      }

      /* In-chat Image Display */
      .copilot-msg-images {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-bottom: 8px;
      }

      .copilot-msg-image-wrap {
        position: relative;
        border-radius: 6px;
        overflow: hidden;
        border: 1px solid #444;
        background: #111;
        max-width: 240px;
      }

      .copilot-chat-img {
        max-width: 100%;
        max-height: 180px;
        display: block;
        cursor: pointer;
        transition: transform 0.2s;
      }

      .copilot-chat-img:hover {
        transform: scale(1.02);
      }

      .copilot-btn-ref-plane {
        display: block;
        width: 100%;
        background: rgba(30, 30, 30, 0.95);
        border: none;
        border-top: 1px solid #444;
        color: #3498db;
        font-size: 10px;
        font-weight: 600;
        padding: 4px 6px;
        cursor: pointer;
        text-align: center;
        transition: all 0.15s ease;
      }

      .copilot-btn-ref-plane:hover {
        background: #2980b9;
        color: #fff;
      }

      /* Microphone Voice Button (Web Speech API) */
      .copilot-mic-btn {
        width: 34px;
        height: 34px;
        background-color: #2b2b2b;
        border: 1px solid #3e3e3e;
        border-radius: 6px;
        color: #e0e0e0;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 15px;
        transition: all 0.2s ease;
        flex-shrink: 0;
      }

      .copilot-mic-btn:hover {
        background-color: #3d3d3d;
        border-color: #e67e22;
        color: #fff;
      }

      .copilot-mic-btn.listening {
        background-color: #c0392b;
        border-color: #e74c3c;
        color: #ffffff;
        box-shadow: 0 0 12px rgba(231, 76, 60, 0.8);
        animation: micPulse 1.2s infinite alternate ease-in-out;
      }

      @keyframes micPulse {
        0% { transform: scale(1); box-shadow: 0 0 4px rgba(231, 76, 60, 0.4); }
        100% { transform: scale(1.08); box-shadow: 0 0 16px rgba(231, 76, 60, 0.9); }
      }

      .copilot-send-btn {
        width: 34px;
        height: 34px;
        background: linear-gradient(135deg, #e67e22, #d35400);
        border: none;
        border-radius: 6px;
        color: white;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: all 0.15s ease;
        flex-shrink: 0;
      }

      .copilot-send-btn[hidden],
      .blender-copilot-panel.local-only :is(.copilot-turn-options,.copilot-skills-bar,.copilot-quick-prompts,
        .copilot-img-btn,.copilot-mic-btn,#copilot-btn-wake,#copilot-btn-live-voice,.refine-btn) { display: none; }
      .copilot-local-notice { display: none; }
      .local-only .copilot-local-notice {
        display: block; font-size: 12px; color: #8ee1dc; background: #153637; padding: 9px 12px;
      }
      .copilot-settings-modal.local-choice > .settings-row:not(#group-local-ai-routing) { display: none !important; }
      #group-local-ai-routing .settings-hint { color: #b4b9c3; line-height: 1.45; }
      #group-local-ai-routing .settings-select { min-width: 0; }
      #btn-local-probe { background: #245253; color: #d9ffff; border-color: #347576; }
      #btn-local-probe:hover { background: #316666; }
      .copilot-send-btn:hover {
        filter: brightness(1.15);
        transform: scale(1.04);
      }

      .copilot-send-btn:disabled {
        opacity: 0.4;
        cursor: not-allowed;
        transform: none;
      }

      /* Floating Open Pill Button (when Copilot is closed) */
      .copilot-fab-btn {
        position: absolute;
        bottom: 14px;
        left: 14px;
        right: auto;
        height: 32px;
        padding: 0 13px;
        background: linear-gradient(135deg, #e67e22, #d35400);
        color: white;
        border: 1px solid rgba(255, 255, 255, 0.25);
        border-radius: 16px;
        font-weight: 600;
        font-size: 11.5px;
        display: flex;
        align-items: center;
        gap: 6px;
        cursor: pointer;
        box-shadow: 0 6px 18px rgba(230, 126, 34, 0.35);
        z-index: 30;
        transition: all 0.2s ease;
      }

      .copilot-fab-btn:hover {
        transform: translateY(-2px);
        box-shadow: 0 12px 28px rgba(230, 126, 34, 0.6);
      }

      /* Settings Modal */
      .copilot-settings-modal {
        position: absolute;
        inset: 44px 0 0 0;
        background-color: #222222;
        padding: 16px;
        display: flex;
        flex-direction: column;
        gap: 12px;
        z-index: 10;
        overflow-y: auto;
      }

      .copilot-settings-modal.hidden {
        display: none;
      }

      .settings-title {
        font-size: 13px;
        font-weight: 600;
        color: #fff;
        border-bottom: 1px solid #333;
        padding-bottom: 6px;
      }

      .settings-row {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }

      .settings-label {
        font-size: 11px;
        color: #aaa;
      }

      .settings-input, .settings-select {
        background-color: #161616;
        border: 1px solid #3a3a3a;
        color: #eee;
        padding: 6px 8px;
        border-radius: 4px;
        font-size: 12px;
      }

      .settings-group {
        display: flex;
        flex-direction: column;
        gap: 8px;
        background: #1c1c1c;
        padding: 10px;
        border-radius: 6px;
        border: 1px solid #333333;
      }

      .settings-hint {
        font-size: 10.5px;
        color: #888888;
        line-height: 1.35;
      }

      .settings-btn-test {
        background: #2c3e50;
        color: #ecf0f1;
        border: 1px solid #34495e;
        border-radius: 4px;
        padding: 5px 10px;
        font-size: 11px;
        cursor: pointer;
        font-weight: 500;
        transition: all 0.15s ease;
      }

      .settings-btn-test:hover {
        background: #34495e;
        color: #ffffff;
      }

      .settings-test-status {
        font-size: 11px;
        font-weight: 500;
      }

      .settings-footer {
        margin-top: auto;
        display: flex;
        justify-content: flex-end;
        gap: 8px;
      }

      .settings-btn {
        background: #393d44; color: #eee;
        padding: 6px 14px;
        border-radius: 4px;
        font-size: 12px;
        cursor: pointer;
        border: 1px solid #444;
      }

      @keyframes spin {
        0% { transform: rotate(0deg); }
        100% { transform: rotate(360deg); }
      }

      .copilot-thinking-box {
        background: #1e222a;
        border: 1px solid #34495e;
        border-radius: 8px;
        padding: 12px 14px;
        margin: 8px 0;
        box-shadow: 0 4px 12px rgba(0,0,0,0.4);
      }

      .copilot-stream-bubble {
        display: flex;
        flex-direction: column;
        gap: 8px;
        background: var(--surface-1, #23272e);
        border: 1px solid var(--border-base, #2d323c);
        color: var(--text-primary, #eceff4);
      }

      .copilot-stream-status {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 11.5px;
        font-weight: 500;
        color: var(--text-secondary, #a2abb9);
        padding-bottom: 6px;
        border-bottom: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
      }

      .copilot-stream-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--accent-primary, #d97706);
        flex-shrink: 0;
      }

      .copilot-stream-spinner {
        width: 12px;
        height: 12px;
        border: 1.75px solid var(--accent-primary, #d97706);
        border-top-color: transparent;
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
        display: inline-block;
      }

      .copilot-stream-model {
        margin-left: auto;
        font-size: 10.5px;
        color: var(--text-muted, #96a0b0);
        font-family: "JetBrains Mono", Consolas, monospace;
      }

      .copilot-stream-prose {
        font-size: 12.5px;
        line-height: 1.5;
        color: var(--text-primary, #eceff4);
      }

      .copilot-stream-prose[hidden] {
        display: none;
      }

      .copilot-stream-code-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        align-self: flex-start;
        padding: 4px 9px;
        border-radius: 5px;
        background: var(--surface-2, #2b3039);
        border: 1px solid var(--border-base, #2d323c);
        color: var(--semantic-info, #38bdf8);
        font-size: 11.5px;
        font-weight: 500;
        font-variant-numeric: tabular-nums;
      }

      .copilot-stream-code-badge[hidden] {
        display: none;
      }

      .copilot-stream-lines {
        font-variant-numeric: tabular-nums;
        font-weight: 600;
      }

      .blender-construction-hud {
        position: absolute;
        top: 20px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 1000;
        pointer-events: auto;
        display: flex;
        align-items: center;
        gap: 12px;
        background: rgba(18, 22, 28, 0.96);
        border: 1px solid rgba(0, 206, 201, 0.45);
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6), 0 0 18px rgba(0, 206, 201, 0.25);
        border-radius: 30px;
        padding: 8px 18px 8px 14px;
        color: #fff;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        animation: hudFadeIn 0.3s cubic-bezier(0.16, 1, 0.3, 1);
        transition: opacity 0.35s ease, transform 0.35s ease;
      }

      .blender-construction-hud.hud-hidden {
        opacity: 0;
        transform: translate(-50%, -15px) scale(0.92);
        pointer-events: none;
      }

      @keyframes hudFadeIn {
        from { opacity: 0; transform: translate(-50%, -12px) scale(0.95); }
        to { opacity: 1; transform: translate(-50%, 0) scale(1); }
      }

      .hud-pulse-dot {
        width: 10px;
        height: 10px;
        background: #00cec9;
        border-radius: 50%;
        box-shadow: 0 0 8px #00cec9;
        animation: hudPulse 1.2s infinite ease-in-out;
      }

      @keyframes hudPulse {
        0%, 100% { transform: scale(0.85); opacity: 0.7; }
        50% { transform: scale(1.3); opacity: 1; box-shadow: 0 0 14px #00cec9; }
      }

      .hud-badge-tag {
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.6px;
        color: #00cec9;
        text-transform: uppercase;
        background: rgba(0, 206, 201, 0.12);
        padding: 2px 7px;
        border-radius: 10px;
        border: 1px solid rgba(0, 206, 201, 0.3);
      }

      .hud-step-text {
        font-size: 12.5px;
        font-weight: 600;
        color: #ffffff;
        max-width: 320px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .hud-sub-text {
        font-size: 11px;
        color: #a0aec0;
        margin-top: 1px;
        max-width: 320px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .hud-skip-btn {
        background: rgba(255, 255, 255, 0.1);
        border: 1px solid rgba(255, 255, 255, 0.2);
        color: #e2e8f0;
        font-size: 11px;
        font-weight: 600;
        padding: 4px 10px;
        border-radius: 14px;
        cursor: pointer;
        transition: all 0.2s ease;
        margin-left: 4px;
      }

      .hud-skip-btn:hover {
        background: rgba(231, 76, 60, 0.85);
        border-color: #e74c3c;
        color: #fff;
      }

      .copilot-human-mode-toggle {
        background: rgba(0, 206, 201, 0.15);
        border: 1px solid #00cec9;
        color: #00cec9;
        font-size: 11px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 12px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        white-space: nowrap;
        flex-shrink: 0;
        transition: all 0.2s ease;
      }

      .copilot-human-mode-toggle.disabled {
        background: #2a2a2a;
        border-color: #444;
        color: #888;
      }

      /* Modular Skill Router Bar */
      .copilot-turn-options {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 10px 0;
        background: #1b1d22;
      }
      .copilot-skills-bar {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(76px, 1fr));
        gap: 4px;
        padding: 7px 10px;
        background: #1b1d22;
        border-bottom: 1px solid #2e3138;
        max-height: min(144px, 24vh);
        overflow-y: auto;
        flex-shrink: 0;
      }
      .copilot-skill-pill {
        background: #252830;
        border: 1px solid #383c46;
        color: #c7ced9;
        font-size: 11px;
        font-weight: 500;
        padding: 3px 2px;
        border-radius: 5px;
        cursor: pointer;
        white-space: nowrap;
        transition: background-color 0.15s ease, border-color 0.15s ease;
      }
      .copilot-skill-pill:focus-visible {
        outline: 2px solid #9ed0ff;
      }
      .copilot-skill-pill:hover {
        border-color: #e67e22;
        color: #fff;
      }
      .copilot-skill-pill.auto-active {
        background: rgba(52, 152, 219, 0.16);
        border-color: rgba(84, 160, 255, 0.65);
        color: #9ed0ff;
      }
      .copilot-skill-pill.pinned {
        background: rgba(230, 126, 34, 0.22);
        border-color: #e67e22;
        color: #ffd3a6;
        font-weight: 600;
      }

      .settings-btn.save {
        background-color: #27ae60;
        color: white;
        border-color: #2ecc71;
      }
    `;
    document.head.appendChild(style);
  }

  _createDOM() {
    // 1. Floating Toggle Button (FAB) — mounted inside 3D Viewport so it never overlaps Bottom Dock
    this.fabBtn = document.createElement('button');
    this.fabBtn.className = 'copilot-fab-btn';
    this.fabBtn.style.display = 'flex';
    this.fabBtn.innerHTML = `<span>✨</span><span>Hunger AI Copilot</span>`;
    const vpHost = document.getElementById('viewport-canvas-host') || this.container;
    vpHost.appendChild(this.fabBtn);

    // 2. Main Window Panel
    this.panel = document.createElement('div');
    this.panel.className = 'blender-copilot-panel hidden'; // Hidden by default so right sidebar is never blocked!
    this.panel.innerHTML = `
      <!-- Header -->
      <div class="copilot-header" id="copilot-drag-handle">
        <div class="copilot-title-group">
          <div class="copilot-logo">🤖</div>
          <span class="copilot-title">AI Copilot 3D</span>
          <span class="copilot-provider-badge cloud" id="copilot-badge">🚀 Cloud AI</span>
        </div>
        <div class="copilot-actions">
          <button class="copilot-btn-icon" id="copilot-btn-undo" title="Hoàn tác thao tác 3D vừa dựng (Ctrl+Z)">↩</button>
          <button class="copilot-btn-icon" id="copilot-btn-clear-chat" title="Làm mới khung chat (giữ nguyên cảnh 3D)">🧹</button>
          <button class="copilot-btn-icon" id="copilot-btn-wake" title="Bật/tắt Push-To-Talk Voice (Alt+Shift+V)">🎧</button>
          <button class="copilot-btn-icon" id="copilot-btn-live-voice" aria-label="Toggle Live Voice (Read-only Gemini Live)" aria-pressed="false" title="Live Voice hai chiều (Chỉ đọc · Gemini Live BYOK)">🔊</button>
          <button class="copilot-btn-icon" id="copilot-btn-settings" title="AI Model &amp; Behavior Settings">⚙️</button>
          <button class="copilot-btn-icon" id="copilot-btn-minimize" title="Minimize">_</button>
          <button class="copilot-btn-icon" id="copilot-btn-close" title="Close">✕</button>
        </div>
      </div>

      <div class="copilot-local-notice">Chỉ hỏi đáp văn bản · Không chỉnh sửa cảnh, gửi ảnh hay dùng giọng nói</div>
      <div class="copilot-turn-options">
          <button class="copilot-human-mode-toggle" id="btn-toggle-vision-qa" title="2-Pass Vision Self-Critique: AI chụp lại ảnh 3D vừa dựng, tự soi lỗi & nâng cấp chi tiết">🔍 Vision QA: ON</button>
          <button class="copilot-human-mode-toggle" id="btn-toggle-human-mode" title="Toggle live visual build mode: AI sculpts and assembles objects step-by-step">🎬 Live Build: ON</button>
          <span class="copilot-context-pill" id="copilot-context-badge" title="Current model context" style="display:none;"></span>
      </div>

      <!-- Modular Skill Router Bar (Auto or User-Pinned Specialist Skills) -->
      <div class="copilot-skills-bar" id="copilot-skills-bar" role="group" aria-label="Copilot skills" title="Kỹ năng chuyên môn AI Copilot — Auto tự chọn theo yêu cầu hoặc bấm để ghim">
        <button class="copilot-skill-pill pinned" data-skill="auto" title="Tự động chọn 1–3 kỹ năng phù hợp theo prompt & ảnh">✨ Auto</button>
        ${getCopilotSkillCatalog().map((s) => `<button class="copilot-skill-pill" data-skill="${s.id}" title="${escapeHtml(s.title)} — ${escapeHtml(s.summary)}">${s.icon} ${escapeHtml(s.label)}</button>`).join('')}
      </div>

      <!-- Quick Prompts Bar -->
      <div class="copilot-quick-prompts">
        <button class="quick-chip" data-prompt="Create an aerodynamic red 3D sports supercar">🏎️ Sports Supercar</button>
        <button class="quick-chip" data-prompt="Build a stone medieval castle with watchtowers and gatehouse">🏰 Medieval Castle</button>
        <button class="quick-chip" data-prompt="Create a space exploration starship with plasma thrusters">🚀 Spaceship</button>
        <button class="quick-chip" data-prompt="Create a modern villa swimming pool with clear blue water">🏊 Modern Pool</button>
        <button class="quick-chip" data-prompt="Build a suspension bridge with twin towers and cables">🌉 Suspension Bridge</button>
        <button class="quick-chip" data-prompt="Design a luxury living room interior with leather sofa and coffee table">🛋️ Luxury Living Room</button>
        <button class="quick-chip" data-prompt="Create a modern garden house">🏡 Modern Garden House</button>
        <button class="quick-chip chip-edit" data-prompt="Add a swimming pool in front of the house">➕ Add Front Pool</button>
        <button class="quick-chip chip-edit" data-prompt="Make the roof blue">🎨 Blue Roof</button>
        <button class="quick-chip chip-edit" data-prompt="Add 3 pine trees on the left">🌲 Add 3 Pine Trees</button>
        <button class="quick-chip chip-edit" data-prompt="Rotate the selected object 45 degrees">🔄 Rotate 45°</button>
        <button class="quick-chip" data-prompt="Create a cyberpunk city with neon lights">🏙️ Cyberpunk City</button>
        <button class="quick-chip" data-prompt="Add a battle robot in the center">🤖 Battle Robot</button>
        <button class="quick-chip" data-action="clear-scene" data-prompt="Clear all objects in scene">🗑️ Clear Scene</button>
      </div>

      <!-- Messages View -->
      <div class="copilot-messages" id="copilot-message-list"></div>

      <!-- Attachments Preview Tray -->
      <div class="copilot-attachments-tray" id="copilot-attachments-tray" style="display:none;"></div>
      <div class="copilot-sceneref-menu" id="copilot-sceneref-menu" style="display:none;"></div>

      <!-- Input Area with Image Upload & Voice Microphone Button -->
      <div class="copilot-input-area" id="copilot-input-area">
        <input type="file" id="copilot-file-input" accept="image/png, image/jpeg, image/webp, image/gif" style="display:none;" multiple>
        <button class="copilot-img-btn" id="copilot-img-btn" title="Attach Reference / Concept Art / Blueprint (PNG, JPG, WebP, GIF) or Drag &amp; Drop / Ctrl+V">🖼️</button>
        <button class="copilot-img-btn" id="copilot-viewport-btn" title="Capture current 3D viewport for AI">📷</button>
        <button class="copilot-img-btn" id="copilot-sceneref-btn" title="Attach Reference Image Plane from 3D scene">📌</button>
        <button class="copilot-mic-btn" id="copilot-mic-btn" title="Voice Input (Web Speech API)">🎙️</button>
        <textarea class="copilot-textarea" id="copilot-input" rows="1" placeholder="Ask AI, attach an image 🖼️, or speak 🎙️..."></textarea>
        <button class="copilot-send-btn" id="copilot-send-btn" title="Send Request">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="22" y1="2" x2="11" y2="13"></line>
            <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
          </svg>
        </button>
        <button class="copilot-send-btn" id="copilot-stop-btn" title="Stop AI Generation" hidden style="background:#991b1b;">■</button>
      </div>

      <!-- Settings Overlay Modal (Official Verified Providers & Behavior) -->
      <div class="copilot-settings-modal hidden" id="copilot-settings-modal">
        <div class="settings-title">AI Copilot 3D — Cài đặt Mô hình</div>
        <div class="settings-row" id="group-local-ai-routing" style="border-top: 1px solid #333; padding-top: 10px; margin-top: 4px;">
          <label class="settings-label" for="settings-routing-mode">Nơi xử lý yêu cầu</label>
          <select class="settings-select" id="settings-routing-mode">
            <option value="cloud_only">☁️ Cloud Only (mặc định)</option>
            <option value="hybrid_auto">🔀 Hybrid Auto (hỏi đáp Local, tác vụ khác tùy chọn Cloud)</option>
            <option value="local_only">🔒 Local Only (chặn gửi lên Cloud của Studio)</option>
          </select>
          <div id="group-local-companion-config" style="display: none; flex-direction: column; gap: 6px; margin-top: 6px;">
            <label class="settings-label" style="display: flex; align-items: center; gap: 6px; cursor: pointer;">
              <input type="checkbox" id="settings-local-enabled" />
              Kết nối trực tiếp với Ollama hoặc LM Studio trên máy này
            </label>
            <div style="display: flex; gap: 6px;">
              <select class="settings-select" id="settings-local-preset" aria-label="Local AI Preset" style="flex: 1;">
                ${LOCAL_LOOPBACK_PRESETS.map((p) => `<option value="${p.id}">${p.label}</option>`).join('')}
              </select>
              <button type="button" class="settings-btn" id="btn-local-probe">Kiểm tra kết nối</button>
            </div>
            <select class="settings-select" id="settings-local-model" aria-label="Local AI Model">
              <option value="">-- Chưa nạp danh sách model (bấm Kiểm tra kết nối) --</option>
            </select>
            <label class="settings-label" id="row-hybrid-fallback" style="display: none; align-items: center; gap: 6px; cursor: pointer;">
              <input type="checkbox" id="settings-hybrid-fallback" />
              Cho phép gửi yêu cầu, mô tả cảnh 3D và ảnh đính kèm lên Cloud khi cần sửa cảnh, phân tích ảnh hoặc khi Local chưa sẵn sàng. Có thể phát sinh phí.
            </label>
            <div class="settings-hint" id="settings-local-status">Bấm Kiểm tra kết nối để xem các model đã cài.</div>
            <div class="settings-hint" style="color: #9aa0a6;">Local Only chặn AI Cloud của Studio. Câu hỏi và mô tả cảnh được gửi tới ứng dụng trên máy. Hãy kiểm tra cài đặt của ứng dụng đó để chắc chắn model chạy ngoại tuyến.</div>
          </div>
        </div>
        <div class="settings-row">
          <label class="settings-label">Nguồn AI (Cloud Provider)</label>
          <select class="settings-select" id="settings-provider">
            <option value="gemini">✨ Google Gemini (Nhanh &amp; Multimodal)</option>
            <option value="openai">🤖 OpenAI (GPT-4o / GPT-4.1)</option>
            <option value="anthropic">🧠 Anthropic Claude (Sonnet 4.6 / Haiku 4.5 / Opus 4.6)</option>
            <option value="custom" hidden disabled>🏢 Custom (Server OpenAI-Compatible)</option>
          </select>
        </div>

        <div class="settings-row" id="group-gemini-model">
          <label class="settings-label" style="font-weight: 600; color: #4285f4; display: flex; justify-content: space-between;">
            <span>✨ Chọn Model Gemini</span>
            <span style="font-size: 11px; color: #888;">(Google AI)</span>
          </label>
          <select class="settings-input" id="settings-gemini-model" style="cursor: pointer; font-size: 13px; font-weight: 500; padding: 7px 8px; background: #26292b; color: #fff; border: 1px solid #3d4448;">
            <option value="gemini-3.5-flash-lite" selected style="color: #fff;">gemini-3.5-flash-lite (Khuyên dùng — Nhanh &amp; Vision)</option>
            <option value="gemini-3.1-flash-lite" style="color: #fff;">gemini-3.1-flash-lite (Ổn định &amp; Vision)</option>
            <option value="gemini-3.8-flash" style="color: #fff;">gemini-3.8-flash (Suy luận &amp; Vision)</option>
            <option value="gemini-3-flash-preview" style="color: #fff;">gemini-3-flash-preview (Preview &amp; Vision)</option>
            <option value="gemini-4-hydrogen" style="color: #fff;">gemini-4-hydrogen (Gemini 4 Hydrogen &amp; Vision)</option>
            <option value="gemma-4-31b-it" style="color: #fff;">gemma-4-31b-it (Text only)</option>
          </select>
        </div>

        <div class="settings-row" id="group-openai-model" style="display: none;">
          <label class="settings-label" style="font-weight: 600; color: #1abc9c; display: flex; justify-content: space-between;">
            <span>🤖 Chọn Model OpenAI</span>
            <span style="font-size: 11px; color: #888;">(OpenAI API)</span>
          </label>
          <select class="settings-input" id="settings-openai-model" style="cursor: pointer; font-size: 13px; font-weight: 500; padding: 7px 8px; background: #26292b; color: #fff; border: 1px solid #3d4448;">
            <option value="gpt-4o-mini" selected style="color: #fff;">gpt-4o-mini (Khuyên dùng — Nhanh &amp; Vision)</option>
            <option value="gpt-4.1-mini" style="color: #fff;">gpt-4.1-mini (1M Context &amp; Vision)</option>
            <option value="gpt-4.1" style="color: #fff;">gpt-4.1 (Coding &amp; Vision)</option>
          </select>
        </div>

        <div class="settings-row" id="group-anthropic-model" style="display: none;">
          <label class="settings-label" style="font-weight: 600; color: #d97757; display: flex; justify-content: space-between;">
            <span>🧠 Chọn Model Anthropic Claude</span>
            <span style="font-size: 11px; color: #888;">(Messages API)</span>
          </label>
          <select class="settings-input" id="settings-anthropic-model" style="cursor: pointer; font-size: 13px; font-weight: 500; padding: 7px 8px; background: #26292b; color: #fff; border: 1px solid #3d4448;">
            <option value="claude-sonnet-4-6" selected style="color: #fff;">claude-sonnet-4-6 (Khuyên dùng — Cân bằng &amp; Vision)</option>
            <option value="claude-haiku-4-5-20251001" style="color: #fff;">claude-haiku-4-5-20251001 (Nhanh &amp; Vision)</option>
            <option value="claude-opus-4-6" style="color: #fff;">claude-opus-4-6 (Suy luận sâu &amp; Vision)</option>
          </select>
        </div>

        <div class="settings-row" id="group-custom-model" style="display: none;">
          <label class="settings-label" style="font-weight: 600; color: #f39c12; display: flex; justify-content: space-between;">
            <span>🏢 Chọn Model Custom (Quản trị viên cấu hình)</span>
          </label>
          <select class="settings-input" id="settings-custom-model" style="cursor: pointer; font-size: 13px; font-weight: 500; padding: 7px 8px; background: #26292b; color: #fff; border: 1px solid #3d4448;"></select>
          <div class="settings-hint">Chỉ dùng endpoint HTTPS &amp; khóa vận hành do quản trị viên cấu hình (không hỗ trợ BYOK).</div>
        </div>

        <div class="settings-row">
          <label class="settings-label">🎙️ Ngôn ngữ nhận diện giọng nói</label>
          <select class="settings-select" id="settings-voice-lang">
            <option value="vi-VN">🇻🇳 Tiếng Việt (vi-VN)</option>
            <option value="en-US">🇺🇸 English (en-US)</option>
          </select>
        </div>
        <div class="settings-row">
          <label class="settings-label" for="settings-voice-live-model">🔊 Live Voice (4.8A · Gemini BYOK · Chỉ đọc)</label>
          <div style="display:flex;gap:6px;">
            <select class="settings-select" id="settings-voice-live-model" style="flex:1;">
              ${getRealtimeModels('gemini').map((m) => `<option value="${m.id}">${m.id}</option>`).join('')}
            </select>
            <select class="settings-select" id="settings-voice-name" aria-label="Live Voice speaker" style="width:110px;">
              ${(AI_PROVIDER_CATALOG.providers.gemini.realtime?.voices || ['Kore']).map((v) => `<option value="${v}">${v}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="settings-row">
          <label class="settings-label" style="display: flex; align-items: center; gap: 6px; cursor: pointer;">
            <input type="checkbox" id="settings-autorun" checked />
            Tự động chạy mã tạo hình trong 3D Viewport
          </label>
        </div>
        <div class="settings-row">
          <label class="settings-label" style="display: flex; align-items: center; gap: 6px; cursor: pointer;">
            <input type="checkbox" id="settings-visual-critique" checked />
            🔍 Tự soi ảnh 3D &amp; nâng cấp chi tiết (2-Pass Vision QA)
          </label>
        </div>
        <div class="settings-row">
          <label class="settings-label" style="display: flex; align-items: center; gap: 6px; cursor: pointer;">
            <input type="checkbox" id="settings-human-mode" checked />
            🎬 Hiệu ứng dựng hình từng bước (Live Build)
          </label>
        </div>
        <div class="settings-row">
          <label class="settings-label">Tốc độ hiệu ứng dựng hình</label>
          <select class="settings-select" id="settings-construction-speed">
            <option value="200">Chậm (Chi tiết)</option>
            <option value="130" selected>Bình thường</option>
            <option value="55">Nhanh</option>
          </select>
        </div>
        <div class="settings-row">
          <label class="settings-label" style="display: flex; align-items: center; gap: 6px; cursor: pointer;">
            <input type="checkbox" id="settings-allow-failover" />
            🔄 Cho phép tự chuyển dự phòng OpenAI ↔ Gemini khi nguồn managed tạm bận (gửi nội dung gồm ảnh sang nguồn thứ hai; không áp dụng cho BYOK)
          </label>
        </div>
        <div class="settings-row" id="group-byok-key">
          <label class="settings-label" for="settings-byok-key">🔑 BYOK API Key (theo từng nguồn — miễn trừ credit, chỉ giữ trong phiên hiện tại)</label>
          <div style="display: flex; gap: 6px;">
            <input class="settings-input" id="settings-byok-key" type="password" autocomplete="off" placeholder="Nhập key mới cho nguồn đang chọn (để trống để giữ nguyên)..." style="flex: 1;" />
            <button type="button" class="settings-btn" id="btn-clear-byok">Xóa key</button>
          </div>
          <div class="settings-hint" id="settings-byok-status"></div>
        </div>
        <div class="settings-footer">
          <button class="settings-btn" id="settings-cancel">Cancel</button>
          <button class="settings-btn save" id="settings-save">Save Settings</button>
        </div>
      </div>
    `;

    this.container.appendChild(this.panel);

    // Cache DOM references
    this.messageList = this.panel.querySelector('#copilot-message-list');
    this.textarea = this.panel.querySelector('#copilot-input');
    this.sendBtn = this.panel.querySelector('#copilot-send-btn');
    this.stopBtn = this.panel.querySelector('#copilot-stop-btn');
    this.micBtn = this.panel.querySelector('#copilot-mic-btn');
    this.imgBtn = this.panel.querySelector('#copilot-img-btn');
    this.viewportBtn = this.panel.querySelector('#copilot-viewport-btn');
    this.sceneRefBtn = this.panel.querySelector('#copilot-sceneref-btn');
    this.sceneRefMenu = this.panel.querySelector('#copilot-sceneref-menu');
    this.fileInput = this.panel.querySelector('#copilot-file-input');
    this.attachmentsTray = this.panel.querySelector('#copilot-attachments-tray');
    this.badge = this.panel.querySelector('#copilot-badge');
    this.contextBadge = this.panel.querySelector('#copilot-context-badge');
    this.settingsModal = this.panel.querySelector('#copilot-settings-modal');
    this.wakeBtn = this.panel.querySelector('#copilot-btn-wake');
    this.liveVoiceBtn = this.panel.querySelector('#copilot-btn-live-voice');
    this.skillsBar = this.panel.querySelector('#copilot-skills-bar');

    this._updateBadge();
    this._updateContextBadge();
    this._syncSkillsBarUI();
  }

  // =========================================================================
  // EVENT BINDINGS & SPEECH RECOGNITION
  // =========================================================================

  _bindEvents() {
    // Send & Stop clicks
    this.sendBtn.addEventListener('click', () => this.handleUserSubmit());
    this.stopBtn?.addEventListener('click', () => this.stopGeneration());

    // Textarea Enter key (Shift+Enter for newline)
    this.textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.handleUserSubmit();
      }
    });

    // Auto-expand textarea
    this.textarea.addEventListener('input', () => {
      this.textarea.style.height = 'auto';
      this.textarea.style.height = Math.min(this.textarea.scrollHeight, 100) + 'px';
    });

    // Image upload button
    if (this.imgBtn && this.fileInput) {
      this.imgBtn.addEventListener('click', () => this.fileInput.click());
      this.fileInput.addEventListener('change', (e) => {
        const files = Array.from(e.target.files || []);
        if (files.length > 0) void this.addAttachedImages(files, { source: 'picker' });
        this.fileInput.value = '';
      });
    }

    if (this.viewportBtn) {
      this.viewportBtn.addEventListener('click', () => {
        void this.captureViewportAttachment();
      });
    }

    if (this.sceneRefBtn) {
      this.sceneRefBtn.addEventListener('click', () => {
        void this.openSceneReferencePicker();
      });
    }

    // Drag and Drop Image Support (unified intake validates magic bytes & MIME)
    const dropArea = this.panel;
    if (dropArea) {
      ['dragenter', 'dragover'].forEach(eventName => {
        dropArea.addEventListener(eventName, (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropArea.classList.add('copilot-dropzone-active');
        }, false);
      });

      ['dragleave', 'drop'].forEach(eventName => {
        dropArea.addEventListener(eventName, (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropArea.classList.remove('copilot-dropzone-active');
        }, false);
      });

      dropArea.addEventListener('drop', (e) => {
        const dt = e.dataTransfer;
        const files = Array.from(dt?.files || []);
        if (files.length > 0) void this.addAttachedImages(files, { source: 'drop' });
      }, false);
    }

    // Clipboard Paste Image Support (Ctrl+V)
    if (this.textarea) {
      this.textarea.addEventListener('paste', (e) => {
        const dt = e.clipboardData;
        const files = [];
        const items = Array.from(dt?.items || []);
        for (const item of items) {
          if (item && item.kind === 'file') {
            const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
            if (file) files.push(file);
          }
        }
        if (files.length === 0 && dt?.files?.length) {
          files.push(...Array.from(dt.files));
        }
        if (files.length > 0) {
          e.preventDefault();
          void this.addAttachedImages(files, { source: 'paste' });
        }
      });
    }

    // Microphone speech recognition button + unified wake toggle
    if (this.micBtn) {
      this.micBtn.addEventListener('click', () => this._toggleSpeechRecognition());
    }
    if (this.wakeBtn) {
      this.wakeBtn.addEventListener('click', () => {
        const coord = this._getVoiceCoordinator();
        const active = coord.togglePtt();
        this._syncVoiceUI();
        if (active) {
          this.show();
        }
      });
    }
    if (this.liveVoiceBtn) {
      this.liveVoiceBtn.addEventListener('click', () => this.toggleLiveVoice());
    }

    // Quick prompt chips
    this.panel.querySelectorAll('.quick-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = btn.getAttribute('data-action');
        if (action === 'clear-scene') {
          this.clearSceneAndContext();
          return;
        }
        const text = btn.getAttribute('data-prompt');
        this.textarea.value = text;
        this.handleUserSubmit();
      });
    });

    // Minimize toggle
    const btnMin = this.panel.querySelector('#copilot-btn-minimize');
    btnMin.addEventListener('click', () => {
      this.isMinimized = !this.isMinimized;
      this.panel.classList.toggle('minimized', this.isMinimized);
      btnMin.textContent = this.isMinimized ? '▢' : '_';
      this._syncLiveVoiceUI();
    });

    // Close button (hides panel and shows FAB button)
    const btnClose = this.panel.querySelector('#copilot-btn-close');
    btnClose.addEventListener('click', () => this.toggleVisibility(false));

    const btnUndo = this.panel.querySelector('#copilot-btn-undo');
    if (btnUndo) {
      btnUndo.addEventListener('click', () => {
        const sm = typeof window !== 'undefined' ? window.sceneManager : null;
        if (sm?.canUndo?.()) {
          sm.undo();
          this._addBotMessage('↩ Đã hoàn tác thao tác 3D gần nhất.');
        } else {
          this._addBotMessage('ℹ️ Hiện chưa có thao tác nào trong lịch sử Undo.');
        }
      });
    }

    const btnClearChat = this.panel.querySelector('#copilot-btn-clear-chat');
    if (btnClearChat) {
      btnClearChat.addEventListener('click', () => this.clearConversationOnly());
    }

    // FAB open button
    this.fabBtn.addEventListener('click', () => this.toggleVisibility(true));

    // Settings modal open/close
    const btnSettings = this.panel.querySelector('#copilot-btn-settings');
    btnSettings.addEventListener('click', () => this._openSettingsModal());

    const btnToggleVision = this.panel.querySelector('#btn-toggle-vision-qa');
    if (btnToggleVision) {
      btnToggleVision.addEventListener('click', () => {
        this._setVisionQa(this.settings.visualCritique === false);
        this._updateVisionQaToggleBtn();
        this._saveSettings();
        const label = this.settings.visualCritique !== false
          ? 'ON (AI tự chụp viewport 3D sau Pass 1 để soi lỗi & nâng cấp chi tiết)'
          : 'OFF (1-Pass nhanh)';
        this._addBotMessage(`🔍 2-Pass Vision Self-Critique: **${label}**.`);
      });
      this._updateVisionQaToggleBtn();
    }

    const btnToggleHuman = this.panel.querySelector('#btn-toggle-human-mode');
    if (btnToggleHuman) {
      btnToggleHuman.addEventListener('click', () => {
        this.settings.humanConstructionMode = !this.settings.humanConstructionMode;
        this._updateHumanModeToggleBtn();
        this._saveSettings();
        const modeLabel = this.settings.humanConstructionMode ? 'ON (Simulate step-by-step 3D sculpting)' : 'OFF (Instant build)';
        this._addBotMessage(`🎬 Live visual construction mode: **${modeLabel}**.`);
      });
      this._updateHumanModeToggleBtn();
    }

    const btnCancel = this.panel.querySelector('#settings-cancel');
    btnCancel.addEventListener('click', () => this.settingsModal.classList.add('hidden'));

    const btnSave = this.panel.querySelector('#settings-save');
    btnSave.addEventListener('click', () => this._saveSettingsFromModal());

    // Modular Skill Pills toggle (Auto vs Pin up to 3 specialist skills)
    if (this.skillsBar) {
      this.skillsBar.addEventListener('click', (e) => {
        const pill = e.target.closest?.('.copilot-skill-pill');
        if (!pill) return;
        const skillId = pill.dataset.skill;
        if (skillId === 'auto') {
          this.setPinnedSkills([]);
        } else {
          const next = new Set(this.pinnedSkills);
          if (next.has(skillId)) next.delete(skillId);
          else {
            if (next.size >= 3) {
              const first = next.values().next().value;
              if (first) next.delete(first);
            }
            next.add(skillId);
          }
          this.setPinnedSkills([...next]);
        }
      });
    }
  }

  _updateVisionQaToggleBtn() {
    const btn = this.panel?.querySelector('#btn-toggle-vision-qa');
    if (!btn) return;
    const enabled = this.settings.visualCritique !== false;
    btn.textContent = enabled ? '🔍 Vision QA: ON' : '🔍 Vision QA: OFF';
    btn.classList.toggle('disabled', !enabled);
  }

  getSkills() {
    return getCopilotSkillCatalog();
  }

  setPinnedSkills(ids = []) {
    const resolved = [];
    for (const raw of Array.isArray(ids) ? ids : []) {
      const id = resolveCopilotSkillId(raw);
      if (id && !resolved.includes(id)) resolved.push(id);
      if (resolved.length >= 3) break;
    }
    this.pinnedSkills = new Set(resolved);
    this._syncSkillsBarUI();
    return [...this.pinnedSkills];
  }

  selectSkills(userPrompt = '', options = {}) {
    const selected = selectCopilotSkills(userPrompt, {
      images: options.images || [],
      liveScene: options.liveScene ?? this._describeLiveScene(),
      pinnedSkillIds: options.pinnedSkillIds ?? [...this.pinnedSkills],
      maxSkills: options.maxSkills || 3,
    });
    this.lastActiveSkills = selected;
    this._syncSkillsBarUI();
    return selected;
  }

  _syncSkillsBarUI() {
    if (!this.skillsBar) return;
    const pinned = this.pinnedSkills || new Set();
    const autoIds = new Set((this.lastActiveSkills || []).map((s) => s.id));
    this.skillsBar.querySelectorAll('.copilot-skill-pill').forEach((btn) => {
      const id = btn.dataset.skill;
      btn.setAttribute('aria-pressed', String(id === 'auto' ? pinned.size === 0 : pinned.has(id)));
      if (id === 'auto') {
        btn.classList.toggle('pinned', pinned.size === 0);
        btn.classList.remove('auto-active');
      } else {
        const isPinned = pinned.has(id);
        btn.classList.toggle('pinned', isPinned);
        btn.classList.toggle('auto-active', !isPinned && autoIds.has(id));
      }
    });
  }

  // Convenient visibility toggle aliases for studio integration
  show() { this.toggleVisibility(true); }
  hide() { this.toggleVisibility(false); }
  toggle() { this.toggleVisibility(); }

  _invalidateStaleChatImageControls() {
    if (!this.messageList?.querySelectorAll) return;
    this.messageList.querySelectorAll('.copilot-btn-ref-plane').forEach((btn) => {
      btn.disabled = true;
      btn.dataset.stale = '1';
    });
    this.messageList.querySelectorAll('.copilot-msg-images').forEach((el) => {
      el.remove?.();
    });
  }

  _closeActiveVisualDialogs() {
    if (this._activeAnnotationOverlay) {
      const ov = this._activeAnnotationOverlay;
      this._activeAnnotationOverlay = null;
      try { ov.dispose?.(); } catch (_) {}
    }
    this.voiceControls?.closeShareComposer?.();
  }

  _clearTransientImages() {
    this._intake?.clear?.();
    this.attachedImages = [];
    this._pendingAttachmentCount = 0;
    this._lastHeroImages = [];
    this._lastHeroPrompt = '';
    this._lastHeroSceneEpoch = null;
    this._closeActiveVisualDialogs();
    if (this.sceneRefMenu) {
      this.sceneRefMenu.style.display = 'none';
      this.sceneRefMenu.innerHTML = '';
    }
    this._renderAttachmentsTray();
  }

  _cancelActiveObservations() {
    this._observationEpoch = (this._observationEpoch || 0) + 1;
    if (this._activeObservationControllers) {
      for (const ac of this._activeObservationControllers) {
        try { ac.abort(Object.assign(new Error('Observation cancelled.'), { code: 'E_CANCELLED' })); } catch (_) {}
      }
      this._activeObservationControllers.clear();
    }
    this._lastObservationSummary = null;
  }

  _cancelActiveSelfCorrection() {
    this._selfCorrectionEpoch = (this._selfCorrectionEpoch || 0) + 1;
    if (this._activeSelfCorrectionControllers) {
      for (const ac of this._activeSelfCorrectionControllers) {
        try { ac.abort(Object.assign(new Error('Self-correction cancelled.'), { code: 'E_CANCELLED' })); } catch (_) {}
      }
      this._activeSelfCorrectionControllers.clear();
    }
  }

  _getComparisonStore() {
    if (!this._comparisonStore) this._comparisonStore = createSceneComparisonStore();
    return this._comparisonStore;
  }

  _clearComparisonCards(reason = 'cleared') {
    this._comparisonStore?.revokeAll?.(reason);
    this._activeComparisonCard?.dispose();
    this._activeComparisonCard = null;
    this._lastDslSelfCorrection = null;
    this._lastSelfCorrectionTrace = null;
  }

  dispose() {
    this._disposed = true;
    this._conversationEpoch = (this._conversationEpoch || 0) + 1;
    this._cancelActiveObservations();
    this._cancelActiveSelfCorrection();
    this._clearComparisonCards('disposed');
    this.stopGeneration();
    this._clearTransientImages();
    this.voiceCoordinator?.stopPtt?.();
    this.liveVoiceCoordinator?.endSession?.();
  }

  clearSceneAndContext() {
    this._conversationEpoch = (this._conversationEpoch || 0) + 1;
    this._cancelActiveBuildAnimation();
    if (this._activeTurnHasImages) this.stopGeneration();
    this._cancelActiveObservations();
    this._cancelActiveSelfCorrection();
    this._clearComparisonCards('clear_scene');
    const studioInst = this.studio || (typeof window !== 'undefined' ? window.studio : null);
    if (studioInst && typeof studioInst.clearScene === 'function') {
      studioInst.clearScene();
    } else if (typeof window !== 'undefined' && window.sceneManager?.clearScene) {
      window.sceneManager.clearScene();
    }
    this.conversationContext.lastModelType = null;
    this.conversationContext.lastModelName = null;
    this.conversationContext.lastModelGroup = null;
    this.conversationContext.createdObjects = [];
    this.conversationContext.turns = [];
    this._invalidateStaleChatImageControls();
    this._clearTransientImages();
    this._updateContextBadge();
    this._addBotMessage('🧹 Đã xóa toàn bộ cảnh 3D và làm mới ngữ cảnh hội thoại.');
  }

  clearConversationOnly() {
    this._conversationEpoch = (this._conversationEpoch || 0) + 1;
    this._cancelActiveBuildAnimation();
    if (this._activeTurnHasImages) this.stopGeneration();
    this._cancelActiveObservations();
    this.conversationContext.turns = [];
    this._cancelActiveSelfCorrection();
    this._clearComparisonCards('clear_conversation');
    this._invalidateStaleChatImageControls();
    this._clearTransientImages();
    if (this.messageList) {
      this.messageList.innerHTML = '';
    }
    this._updateContextBadge();
    this._addBotMessage('🧹 Đã làm mới lịch sử trò chuyện Copilot (cảnh 3D vẫn được giữ nguyên).');
  }

  toggleVisibility(visible) {
    this.isVisible = visible !== undefined ? visible : !this.isVisible;
    this.panel?.classList?.toggle?.('hidden', !this.isVisible);
    if (this.fabBtn?.style) this.fabBtn.style.display = this.isVisible ? 'none' : 'flex';
    if (!this.isVisible) {
      this.voiceCoordinator?.stopPtt?.();
      this.liveVoiceCoordinator?.endSession?.();
    }
    this._syncLiveVoiceUI();
  }

  // =========================================================================
  // UNIFIED VOICE COORDINATOR & WAKE COMMANDS ("Copilot ơi...")
  // =========================================================================

  _getVoiceCoordinator() {
    if (!this.voiceCoordinator) {
      this.voiceCoordinator = getSharedVoiceCoordinator({ lang: this.settings.voiceLang || 'vi-VN' });
    }
    return this.voiceCoordinator;
  }

  _initSpeechRecognition() {
    const coord = this._getVoiceCoordinator();
    coord.setLang(this.settings.voiceLang || 'vi-VN');
    coord.setBeforeStartHook?.(() => {
      if (this.isLocalOnlyMode()) return false;
      this.liveVoiceCoordinator?.endSession?.();
      return true;
    });
    coord.setHandlers({
      onCopilotWakeOnly: () => {
        this.show();
        this._addBotMessage('👋 **Copilot đây!** Bạn muốn mình dựng mô hình gì hoặc sửa gì trong cảnh 3D?');
      },
      onCopilotCommand: async (decision) => {
        const cmd = decision?.command;
        if (this.textarea) this.textarea.value = '';
        if (cmd === 'open_copilot') {
          this.show();
        } else if (cmd === 'close_copilot') {
          this.hide();
        } else if (cmd === 'stop_generation') {
          this.stopGeneration();
        } else if (cmd === 'undo_last') {
          const res = await this.undoLastAgentTurn();
          if (res?.ok) {
            this._addBotMessage(`↩️ Đã hoàn tác ${res.undoneSteps} bước của lượt AI gần nhất.`);
          } else if (res?.code === 'E_PERMISSION') {
            this._addBotMessage('🔒 Đang ở chế độ chỉ đọc (`autoRunCode` tắt), không thể hoàn tác cảnh qua giọng nói.');
          }
        }
      },
      onCopilotQuery: async (decision) => {
        const prompt = String(decision?.query || '').trim();
        if (!prompt) return;
        this.show();
        this.isMinimized = false;
        this.panel?.classList?.remove?.('minimized');
        this._voicePromptActive = true;
        try {
          await this.sendPrompt(prompt);
        } finally {
          this._voicePromptActive = false;
        }
      }
    });

    if (!this._unsubscribeVoice) {
      this._unsubscribeVoice = coord.subscribe((snap) => {
        if (snap.mode === 'copilot' && this.textarea && snap.lastTranscript) {
          this.textarea.value = snap.lastTranscript;
          this.textarea.style.height = 'auto';
          this.textarea.style.height = Math.min(this.textarea.scrollHeight, 100) + 'px';
        }
        this._syncVoiceUI(snap);
      });
    }
    this._syncVoiceUI(coord.getSnapshot());
    return coord.session;
  }

  _syncVoiceUI(snap = this._getVoiceCoordinator().getSnapshot()) {
    const directCopilot = snap.mode === 'copilot' && snap.isActive;
    this.isListening = directCopilot;

    if (this.micBtn) {
      this.micBtn.classList.toggle('listening', directCopilot);
      this.micBtn.title = directCopilot
        ? 'Đang nghe Push-To-Talk — Bấm để dừng'
        : 'Nhấn để nói lệnh AI Copilot (Push-To-Talk)';
    }
    if (this.textarea) {
      if (!this._originalPlaceholder) {
        this._originalPlaceholder = this.textarea.placeholder;
      }
      this.textarea.placeholder = directCopilot
        ? '🎙️ Đang nghe Push-To-Talk... nói yêu cầu 3D của bạn!'
        : this.isLocalOnlyMode() ? 'Hỏi về cảnh 3D hoặc kỹ thuật dựng hình…' : this._originalPlaceholder;
    }
    if (this.wakeBtn) {
      this.wakeBtn.style.color = directCopilot ? '#1dd1a1' : '';
      this.wakeBtn.title = directCopilot
        ? 'Đang nghe Push-To-Talk (Alt+Shift+V để tắt)'
        : 'Bật/tắt Push-To-Talk Voice (Alt+Shift+V)';
    }
  }

  _toggleSpeechRecognition() {
    if (this.isLocalOnlyMode()) {
      this._addBotMessage('🔒 Đang bật chế độ **Local Only** — Push-To-Talk (Web Speech API) gửi âm thanh tới dịch vụ nhận diện của trình duyệt nên đã tạm khóa.');
      return;
    }
    const coord = this._getVoiceCoordinator();
    coord.setLang(this.settings.voiceLang || 'vi-VN');
    const started = coord.togglePtt();
    this._syncVoiceUI();
    if (!started && coord.session?.state === 'error') {
      this._addBotMessage('⚠️ Trình duyệt không hỗ trợ Web Speech API hoặc chưa cấp quyền micro. Hãy dùng Google Chrome / Microsoft Edge.');
    }
  }

  _stopSpeechRecognition() {
    this.voiceCoordinator?.stopPtt?.();
    this._syncVoiceUI();
  }

  _getLiveVoiceCoordinator() {
    if (!this.liveVoiceCoordinator) {
      this.liveVoiceCoordinator = new LiveVoiceCoordinator({
        copilot: this,
        pttCoordinator: this._getVoiceCoordinator(),
        commandRegistry: this.commandRegistry || (typeof window !== 'undefined' ? (window.app?.commandRegistry || window.commandRegistry) : null),
        agent: typeof window !== 'undefined' ? window.agent : null,
        onTranscriptEntry: ({ role, text }) => {
          if (!text) return;
          if (role === 'user') this._addUserMessage(`🎙️ ${text}`);
          else this._addBotMessage(`🔊 ${text}`);
        },
        onStateChange: (snap) => this._syncLiveVoiceUI(snap),
      });
    }
    return this.liveVoiceCoordinator;
  }

  _initLiveVoice() {
    if (!this.panel || this.voiceControls) return;
    const vpHost = typeof document !== 'undefined' ? document.getElementById('viewport-canvas-host') : null;
    this.voiceControls = createVoiceControlsUI({
      panel: this.panel,
      viewportHost: vpHost || this.container,
      handlers: {
        onToggleMode: () => {
          const live = this._getLiveVoiceCoordinator();
          live.setActionMode(live.actionMode === 'actions' ? 'readonly' : 'actions');
        },
        onRequestUndo: () => this._getLiveVoiceCoordinator().requestUndoLastTurn(),
        onConfirmPlan: (opts) => this._getLiveVoiceCoordinator().confirmPendingPlan(opts),
        onRevisePlan: () => this._getLiveVoiceCoordinator().revisePendingPlan(),
        onCancelPlan: () => this._getLiveVoiceCoordinator().cancelPendingPlan({ reason: 'user_clicked_cancel' }),
        onToggleMute: () => this._getLiveVoiceCoordinator().toggleMute(),
        onStopTurn: () => this._getLiveVoiceCoordinator().stopTurn(),
        onEndSession: () => {
          this._closeActiveVisualDialogs();
          this._getLiveVoiceCoordinator().endSession();
        },
        onListVoiceShareSources: (src) => {
          const choices = src === 'tray' ? this.attachedImages : listSceneReferencePlanes(window.sceneManager);
          return choices.map(({ id, name }) => ({ id, name }));
        },
        onCancelVoiceShare: () => this.liveVoiceCoordinator?.cancelImageShare(),
        onPickVoiceShareSource: (...args) => this._pickVoiceShareSource(...args),
        onAnnotateVoiceShareDraft: (draft, onUpdated) => {
          if (!draft?.item) return;
          this._closeActiveAnnotationOnly();
          const ov = openAnnotationOverlay({
            item: draft.item,
            baseItem: draft.baseItem,
            originalDataUrl: draft.originalDataUrl || draft.item.dataUrl,
            initialAnnotations: draft.annotations || [],
            maxDim: 1024,
            maxDataUrlBytes: 340_000,
            onApply: (res) => {
              if (this._activeAnnotationOverlay !== ov) return false;
              this._activeAnnotationOverlay = null;
              onUpdated(res);
              return true;
            },
            onCancel: () => { if (this._activeAnnotationOverlay === ov) this._activeAnnotationOverlay = null; },
          });
          this._activeAnnotationOverlay = ov;
          return () => { if (this._activeAnnotationOverlay === ov) this._closeActiveAnnotationOnly(); };
        },
        onSendVoiceShare: (opts) => this._getLiveVoiceCoordinator().shareImageOnce(opts),
        onVerifyReadOnly: () => this._getLiveVoiceCoordinator().verifyCurrentSceneReadOnly(),
        onRetry: () => {
          this.liveVoiceCoordinator?.endSession?.();
          this.toggleLiveVoice();
        },
        onOpenSettings: () => {
          this.openSettings();
          const provider = this.panel.querySelector('#settings-provider');
          if (provider) {
            provider.value = 'gemini';
            provider.dispatchEvent(new Event('change'));
          }
          this.panel.querySelector('#settings-byok-key')?.focus();
        },
        onSwitchPtt: () => {
          this.liveVoiceCoordinator?.endSession?.();
          this._toggleSpeechRecognition();
        },
        onExpand: () => {
          this.show();
          this.isMinimized = false;
          this.panel?.classList?.remove?.('minimized');
          const minimize = this.panel.querySelector('#copilot-btn-minimize');
          if (minimize) minimize.textContent = '_';
          this._syncLiveVoiceUI();
          this.liveVoiceBtn?.focus();
        },
      },
    });
    window.addEventListener('pagehide', () => this.liveVoiceCoordinator?.endSession());
    this._syncLiveVoiceUI(this._getLiveVoiceCoordinator().getSnapshot());
  }

  _syncLiveVoiceUI(snap = null) {
    const cur = snap || this.liveVoiceCoordinator?.getSnapshot?.() || { phase: 'idle', active: false, lang: this.settings.voiceLang };
    if (this.liveVoiceBtn) {
      const active = Boolean(cur.active);
      this.liveVoiceBtn.classList.toggle('copilot-btn-live-active', active);
      this.liveVoiceBtn.setAttribute('aria-pressed', String(active));
      this.liveVoiceBtn.title = active
        ? (cur.actionMode === 'actions' ? 'Đang mở Live Voice (Hành động · cần xác nhận) — Bấm để kết thúc' : 'Đang mở Live Voice (Chỉ đọc) — Bấm để kết thúc')
        : 'Live Voice hai chiều (Gemini Live BYOK)';
    }
    this.voiceControls?.render?.(cur, { panelMinimized: this.isMinimized, panelVisible: this.isVisible });
  }

  async toggleLiveVoice() {
    const live = this._getLiveVoiceCoordinator();
    if (live.isActive || live.isStarting) {
      live.endSession();
      return false;
    }
    if (this.isLocalOnlyMode()) {
      this.show();
      this._addBotMessage('🔒 Đang bật chế độ **Local Only** — Live Voice sử dụng Cloud Gemini đã bị tạm khóa.');
      return false;
    }
    this.show();
    this.isMinimized = false;
    this.panel?.classList?.remove?.('minimized');
    if (this.isGenerating || this._turnController?.getActiveTurn?.()?.isActive()) {
      this._addBotMessage('Hãy dừng hoặc chờ lượt chat hiện tại kết thúc trước khi bật Live Voice.');
      return false;
    }
    const res = await live.startSession();
    return Boolean(res?.ok);
  }

  // =========================================================================
  // CONTEXT BADGE & SETTINGS MODAL
  // =========================================================================

  _updateHumanModeToggleBtn() {
    const btn = this.panel ? this.panel.querySelector('#btn-toggle-human-mode') : null;
    if (!btn) return;
    if (this.settings.humanConstructionMode !== false) {
      btn.textContent = '🎬 Live Build: ON';
      btn.classList.remove('disabled');
      btn.style.background = 'rgba(0, 206, 201, 0.15)';
      btn.style.borderColor = '#00cec9';
      btn.style.color = '#00cec9';
    } else {
      btn.textContent = '⚡ Instant Build';
      btn.classList.add('disabled');
      btn.style.background = '#2a2a2a';
      btn.style.borderColor = '#555';
      btn.style.color = '#888';
    }
  }

  getAiRoutingMode() {
    return normalizeRoutingMode(this.settings?.aiRoutingMode);
  }

  isLocalOnlyMode() {
    return this.getAiRoutingMode() === AI_ROUTING_MODES.LOCAL_ONLY;
  }

  isHybridCloudAllowed() {
    return this.getAiRoutingMode() === AI_ROUTING_MODES.HYBRID_AUTO && this.settings.allowHybridCloudFallback === true;
  }

  // No secrets or Cloud request in this snapshot. Re-check before promoting a local turn.
  _fallbackIdentity() {
    const provider = this.settings.provider;
    return JSON.stringify([
      provider, this._modelForProvider(provider), this._getByokScope(),
      this._byokEpoch || 0, this._byokProviderVersions?.[provider] || 0,
      this.settings.localAiEnabled, this.settings.localAiPreset, this.settings.localAiModel,
      this._userSelectionVersion || 0,
    ]);
  }

  setAiRoutingMode(nextMode, { persist = true } = {}) {
    const mode = normalizeRoutingMode(nextMode);
    const prev = this.getAiRoutingMode();
    this.settings.aiRoutingMode = mode;
    if (mode === AI_ROUTING_MODES.LOCAL_ONLY) {
      // Immediately halt every active Cloud egress channel when entering Local Only.
      this.stopGeneration();
      this.voiceCoordinator?.stopPtt?.();
      this.liveVoiceCoordinator?.cancelImageShare?.();
      this.liveVoiceCoordinator?.endSession?.({
        phase: 'idle',
        error: { code: 'E_LOCAL_ONLY_BLOCKED', message: 'Đã đóng phiên Live Voice khi chuyển sang chế độ Local Only.' },
      });
      this._cancelActiveObservations();
      this._cancelActiveSelfCorrection();
    } else if (prev !== mode) {
      this._activeTurnPlan?.turn?.isActive?.() && this.stopGeneration();
    }
    this._updateBadge();
    if (persist) this._saveSettings();
    return mode;
  }

  async probeLocalCompanion(presetId = null) {
    const targetPreset = resolveLoopbackPreset(presetId || this.settings.localAiPreset)?.id || 'ollama_127';
    const pageOrigin = typeof window !== 'undefined' ? String(window.location?.origin || '') : '';
    this._localProbeStatus = { ok: false, state: 'probing', message: 'Đang kiểm tra kết nối Local Companion...', models: [] };
    const request = this._localProbeStatus;
    const res = await probeLocalCompanion({ presetId: targetPreset, pageOrigin });
    if (this._localProbeStatus !== request) return res;
    if (res.ok) {
      this._localModelCatalog.set(targetPreset, new Map(res.models.map(m => [m.id, m])));
      this._localProbeStatus = {
        ok: true,
        state: 'connected', presetId: targetPreset,
        message: res.models.length
          ? `Đã kết nối ${res.label} — tìm thấy ${res.models.length} model${res.cloudBackedCount ? ` (${res.cloudBackedCount} cloud-backed)` : ''}.`
          : `Đã kết nối ${res.label} nhưng chưa có model nào sẵn sàng.`,
        models: res.models,
      };
    } else {
      this._localProbeStatus = {
        ok: false,
        state: 'error', presetId: targetPreset,
        code: res.code,
        message: res.message,
        models: [],
      };
    }
    return res;
  }

  _buildReadOnlyTextPrompt(userPrompt = '') {
    let sceneText = '';
    try {
      const win = typeof window !== 'undefined' ? window : null;
      const root = win?.sceneManager?.rootContainer || win?.sceneManager?.scene || win?.engine?.scene || null;
      if (root) {
        const digest = buildSceneDigest(root, { activeObject: win?.sceneManager?.activeObject || null });
        sceneText = formatSceneDigestForPrompt(digest);
      }
    } catch (_) {}
    let scorecardText = '';
    try {
      const win = typeof window !== 'undefined' ? window : null;
      const root = win?.sceneManager?.rootContainer || win?.sceneManager?.scene || null;
      if (root && typeof computeSceneQualityScorecardSync === 'function') {
        const sc = computeSceneQualityScorecardSync(root, { camera: win?.engine?.camera || null });
        if (sc) scorecardText = formatScorecardForPrompt(sc);
      }
    } catch (_) {}
    return [
      'You are Hunger AI Copilot in read-only text mode.',
      'Answer concisely in the user language (Vietnamese or English).',
      'Capabilities: explain the current 3D scene, summarize the scorecard, answer 3D modeling/PBR/rendering/CAD questions.',
      'STRICT RULES: Do NOT output executable tool-call JSON. Do NOT claim to have edited, created, or deleted scene objects. If asked to modify the scene, explain politely that this turn is read-only text Q&A.',
      sceneText ? `\n=== LIVE SCENE DIGEST ===\n${sceneText}` : '',
      scorecardText ? `\n=== DETERMINISTIC SCORECARD ===\n${scorecardText}` : '',
      userPrompt ? `\nTask: concise text answer only.` : '',
    ].filter(Boolean).join('\n');
  }

  _updateBadge() {
    this._normalizeProviderAndModels();
    const mode = this.getAiRoutingMode();
    const localOnly = mode === AI_ROUTING_MODES.LOCAL_ONLY;
    this.panel?.classList?.toggle?.('local-only', localOnly);
    if (this.textarea && !this.isListening) {
      this._originalPlaceholder ||= this.textarea.placeholder;
      this.textarea.placeholder = localOnly ? 'Hỏi về cảnh 3D hoặc kỹ thuật dựng hình…' : this._originalPlaceholder;
    }
    if (!this.badge) return;
    if (mode === AI_ROUTING_MODES.LOCAL_ONLY) {
      const preset = resolveLoopbackPreset(this.settings.localAiPreset);
      const model = this.settings.localAiModel || 'chưa chọn model';
      this.badge.title = `${preset?.label} · ${model}`;
      this.badge.textContent = this.settings.localAiEnabled && this.settings.localAiModel ? '🔒 Local Only' : '🔒 Local · Chưa kết nối';
      this.badge.classList.remove('cloud');
      return;
    }
    if (mode === AI_ROUTING_MODES.HYBRID_AUTO) {
      const preset = resolveLoopbackPreset(this.settings.localAiPreset);
      const model = this.settings.localAiModel || 'chưa chọn';
      this.badge.title = `${preset?.label} · ${model}`;
      this.badge.textContent = '🔀 Hybrid';
      this.badge.classList.remove('cloud');
      return;
    }
    const p = this.settings.provider;
    const model = this._modelForProvider(p);
    if (p === 'gemini') {
      this.badge.textContent = `✨ Gemini: ${model}`;
    } else if (p === 'openai') {
      this.badge.textContent = `🤖 OpenAI: ${model}`;
    } else if (p === 'anthropic') {
      this.badge.textContent = `🧠 Claude: ${model}`;
    } else {
      this.badge.textContent = `🏢 Custom: ${model || 'Server'}`;
    }
    this.badge.title = this.badge.textContent;
    this.badge.classList.add('cloud');
  }

  _updateContextBadge() {
    if (!this.contextBadge) return;
    if (this.conversationContext.lastModelType) {
      const typeIcons = {
        house: '🏡 House',
        car: '🏎️ Car',
        castle: '🏰 Castle',
        spaceship: '🚀 Spaceship',
        pool: '🏊 Pool',
        bridge: '🌉 Suspension Bridge',
        livingroom: '🛋️ Living Room',
        portal: '🌀 Stargate',
        windmill: '🌾 Windmill',
        robot: '🤖 Robot',
        city: '🏙️ City'
      };
      const label = typeIcons[this.conversationContext.lastModelType] || this.conversationContext.lastModelType;
      this.contextBadge.textContent = `📍 ${label}`;
      this.contextBadge.style.display = 'inline-flex';
    } else {
      this.contextBadge.style.display = 'none';
    }
  }

  openSettings() {
    this.show();
    this._openSettingsModal();
  }

  _openSettingsModal() {
    this._normalizeProviderAndModels();
    this._syncServerModelsToDom();
    const selProvider = this.panel.querySelector('#settings-provider');
    const selGeminiModel = this.panel.querySelector('#settings-gemini-model');
    const selOpenAiModel = this.panel.querySelector('#settings-openai-model');
    const selAnthropicModel = this.panel.querySelector('#settings-anthropic-model');
    const selCustomModel = this.panel.querySelector('#settings-custom-model');
    const selVoiceLang = this.panel.querySelector('#settings-voice-lang');
    const chkAutoRun = this.panel.querySelector('#settings-autorun');
    const chkVision = this.panel.querySelector('#settings-visual-critique');
    const chkHumanMode = this.panel.querySelector('#settings-human-mode');
    const chkFailover = this.panel.querySelector('#settings-allow-failover');
    const selSpeed = this.panel.querySelector('#settings-construction-speed');
    const inpByok = this.panel.querySelector('#settings-byok-key');
    const byokStatus = this.panel.querySelector('#settings-byok-status');
    const btnClearByok = this.panel.querySelector('#btn-clear-byok');

    if (selProvider) selProvider.value = this.settings.provider || 'gemini';
    if (selGeminiModel) selGeminiModel.value = this.settings.geminiModel;
    if (selOpenAiModel) selOpenAiModel.value = this.settings.openAiModel;
    if (selAnthropicModel) selAnthropicModel.value = this.settings.anthropicModel;
    if (selCustomModel) selCustomModel.value = this.settings.customModel;
    if (selVoiceLang) selVoiceLang.value = this.settings.voiceLang || 'vi-VN';
    const selLiveModel = this.panel.querySelector('#settings-voice-live-model');
    const selVoiceName = this.panel.querySelector('#settings-voice-name');
    if (selLiveModel) selLiveModel.value = this.settings.voiceLiveModel || 'gemini-4-live';
    if (selVoiceName) selVoiceName.value = this.settings.voiceName || 'Kore';
    if (chkAutoRun) chkAutoRun.checked = this.settings.autoRunCode !== false;
    if (chkVision) chkVision.checked = this.settings.visualCritique !== false;
    if (chkHumanMode) chkHumanMode.checked = this.settings.humanConstructionMode !== false;
    if (chkFailover) chkFailover.checked = this.settings.allowAutoFailover === true;
    if (selSpeed) selSpeed.value = String(this.settings.constructionSpeed || 130);
    // NEVER prefill raw BYOK secret back into the modal input.
    if (inpByok) inpByok.value = '';

    const refreshByokUi = (provider) => {
      const grpByok = this.panel.querySelector('#group-byok-key');
      const allowed = provider === 'gemini' || provider === 'openai' || provider === 'anthropic';
      if (grpByok) grpByok.style.display = allowed ? 'flex' : 'none';
      if (inpByok) {
        inpByok.disabled = !allowed;
        inpByok.value = '';
      }
      if (byokStatus) {
        const hasKey = allowed && Boolean(this._getByokKey(provider));
        byokStatus.textContent = !allowed
          ? 'BYOK bị vô hiệu hóa cho nguồn Custom.'
          : (hasKey
            ? `Đã lưu khóa BYOK trong phiên cho ${provider} (không hiển thị key thô).`
            : `Chưa có khóa BYOK cho ${provider} (đang dùng chế độ managed).`);
      }
    };

    const updateVisibility = () => {
      const p = selProvider?.value || 'gemini';
      const groupGemini = this.panel.querySelector('#group-gemini-model');
      const groupOpenAi = this.panel.querySelector('#group-openai-model');
      const groupAnthropic = this.panel.querySelector('#group-anthropic-model');
      const groupCustom = this.panel.querySelector('#group-custom-model');
      if (groupGemini) groupGemini.style.display = p === 'gemini' ? 'flex' : 'none';
      if (groupOpenAi) groupOpenAi.style.display = p === 'openai' ? 'flex' : 'none';
      if (groupAnthropic) groupAnthropic.style.display = p === 'anthropic' ? 'flex' : 'none';
      if (groupCustom) groupCustom.style.display = p === 'custom' ? 'flex' : 'none';
      refreshByokUi(p);
    };

    if (btnClearByok) {
      btnClearByok.onclick = () => {
        const p = selProvider?.value || this.settings.provider;
        this._setByokKey(p, '');
        refreshByokUi(p);
      };
    }
    const selRouting = this.panel.querySelector('#settings-routing-mode');
    const grpLocalCfg = this.panel.querySelector('#group-local-companion-config');
    const chkLocalEnabled = this.panel.querySelector('#settings-local-enabled');
    const selLocalPreset = this.panel.querySelector('#settings-local-preset');
    const btnLocalProbe = this.panel.querySelector('#btn-local-probe');
    const selLocalModel = this.panel.querySelector('#settings-local-model');
    const rowHybridFallback = this.panel.querySelector('#row-hybrid-fallback');
    const chkHybridFallback = this.panel.querySelector('#settings-hybrid-fallback');
    const localStatusEl = this.panel.querySelector('#settings-local-status');

    const populateLocalModels = (models = [], selected = '') => {
      if (!selLocalModel) return;
      const list = Array.isArray(models) ? models : [];
      if (!list.length) {
        selLocalModel.innerHTML = selected
          ? `<option value="${this._escapeHTML(selected)}">${this._escapeHTML(selected)} (chưa kiểm tra lại)</option>`
          : '<option value="">-- Chưa nạp danh sách model (bấm Kiểm tra kết nối) --</option>';
        return;
      }
      selLocalModel.innerHTML = list.map((m) => {
        const label = m.cloudBacked ? `${m.id} (☁️ cloud-backed)` : m.id;
        return `<option ${m.cloudBacked ? 'disabled' : ''} value="${this._escapeHTML(m.id)}">${this._escapeHTML(label)}</option>`;
      }).join('');
      selLocalModel.value = list.find(m => !m.cloudBacked && m.id === selected)?.id || list.find(m => !m.cloudBacked)?.id || '';
    };

    const syncLocalUi = () => {
      const m = normalizeRoutingMode(selRouting?.value);
      this.settingsModal.classList.toggle?.('local-choice', m === AI_ROUTING_MODES.LOCAL_ONLY);
      if (grpLocalCfg) grpLocalCfg.style.display = m === AI_ROUTING_MODES.CLOUD_ONLY ? 'none' : 'flex';
      if (rowHybridFallback) rowHybridFallback.style.display = m === AI_ROUTING_MODES.HYBRID_AUTO ? 'flex' : 'none';
    };
    if (selRouting) {
      selRouting.value = this.getAiRoutingMode();
      selRouting.onchange = syncLocalUi;
    }
    if (chkLocalEnabled) chkLocalEnabled.checked = this.settings.localAiEnabled === true;
    if (selLocalPreset) selLocalPreset.value = resolveLoopbackPreset(this.settings.localAiPreset)?.id || 'ollama_127';
    if (chkHybridFallback) chkHybridFallback.checked = this.settings.allowHybridCloudFallback === true;
    const refreshPreset = () => {
      const preset = selLocalPreset?.value;
      const selected = preset === this.settings.localAiPreset ? this.settings.localAiModel : '';
      const status = this._localProbeStatus?.presetId === preset ? this._localProbeStatus : null;
      populateLocalModels(status?.models, selected);
      if (localStatusEl) localStatusEl.textContent = status?.message || 'Bấm Kiểm tra kết nối để xem các model đã cài.';
    };
    if (selLocalPreset) selLocalPreset.onchange = refreshPreset;
    refreshPreset();
    if (btnLocalProbe) {
      btnLocalProbe.onclick = async () => {
        btnLocalProbe.disabled = true;
        if (localStatusEl) localStatusEl.textContent = 'Đang kiểm tra kết nối Local Companion...';
        try {
          const probeRes = await this.probeLocalCompanion(selLocalPreset?.value || 'ollama_127');
          if (selLocalPreset?.value !== probeRes.presetId) return;
          if (localStatusEl) localStatusEl.textContent = this._localProbeStatus.message || probeRes.message || '';
          const preferred = probeRes.models?.find((m) => !m.cloudBacked && m.id === (selLocalModel?.value || this.settings.localAiModel))?.id
            || probeRes.models?.find((m) => !m.cloudBacked)?.id
            || '';
          populateLocalModels(probeRes.models || [], preferred);
          if (selLocalModel && preferred) selLocalModel.value = preferred;
        } finally {
          btnLocalProbe.disabled = false;
        }
      };
    }
    syncLocalUi();
    if (selProvider) selProvider.onchange = updateVisibility;
    updateVisibility();
    this.settingsModal.scrollTop = 0;
    this.settingsModal.classList.remove('hidden');
  }

  _saveSettingsFromModal() {
    const selProvider = this.panel.querySelector('#settings-provider');
    const selGeminiModel = this.panel.querySelector('#settings-gemini-model');
    const selOpenAiModel = this.panel.querySelector('#settings-openai-model');
    const selAnthropicModel = this.panel.querySelector('#settings-anthropic-model');
    const selCustomModel = this.panel.querySelector('#settings-custom-model');
    const selVoiceLang = this.panel.querySelector('#settings-voice-lang');
    const chkAutoRun = this.panel.querySelector('#settings-autorun');
    const chkVision = this.panel.querySelector('#settings-visual-critique');
    const chkHumanMode = this.panel.querySelector('#settings-human-mode');
    const chkFailover = this.panel.querySelector('#settings-allow-failover');
    const selSpeed = this.panel.querySelector('#settings-construction-speed');
    const selRouting = this.panel.querySelector('#settings-routing-mode');
    const chkLocalEnabled = this.panel.querySelector('#settings-local-enabled');
    const selLocalPreset = this.panel.querySelector('#settings-local-preset');
    const selLocalModel = this.panel.querySelector('#settings-local-model');
    const chkHybridFallback = this.panel.querySelector('#settings-hybrid-fallback');

    this._userSelectionVersion = (this._userSelectionVersion || 0) + 1;
    this._hasPersistedProvider = true;

    if (selProvider) this.settings.provider = selProvider.value || 'gemini';
    if (selGeminiModel && selGeminiModel.value) this.settings.geminiModel = selGeminiModel.value;
    if (selOpenAiModel && selOpenAiModel.value) this.settings.openAiModel = selOpenAiModel.value;
    if (selAnthropicModel && selAnthropicModel.value) this.settings.anthropicModel = selAnthropicModel.value;
    if (selCustomModel && selCustomModel.value) this.settings.customModel = selCustomModel.value;
    if (chkFailover) this.settings.allowAutoFailover = Boolean(chkFailover.checked);
    if (chkLocalEnabled) this.settings.localAiEnabled = Boolean(chkLocalEnabled.checked);
    if (selLocalPreset?.value) {
      this.settings.localAiPreset = resolveLoopbackPreset(selLocalPreset.value)?.id || 'ollama_127';
    }
    if (selLocalModel) this.settings.localAiModel = String(selLocalModel.value || '').trim().slice(0, 160);
    if (chkHybridFallback) {
      const revoked = this.settings.allowHybridCloudFallback && !chkHybridFallback.checked;
      this.settings.allowHybridCloudFallback = Boolean(chkHybridFallback.checked);
      if (revoked && this._activeTurnPlan?.routeMode === 'hybrid_auto') this.stopGeneration();
    }
    const prevRoutingMode = this.getAiRoutingMode();
    if (selRouting?.value) {
      const nextRouting = normalizeRoutingMode(selRouting.value);
      if (nextRouting !== prevRoutingMode) this.setAiRoutingMode(nextRouting, { persist: false });
    }
    const prevVoiceLang = this.settings.voiceLang;
    if (selVoiceLang && selVoiceLang.value) {
      this.settings.voiceLang = selVoiceLang.value || 'vi-VN';
      this._getVoiceCoordinator?.()?.setLang?.(this.settings.voiceLang);
    }
    const selLiveModel = this.panel.querySelector('#settings-voice-live-model');
    const selVoiceName = this.panel.querySelector('#settings-voice-name');
    const prevLiveModel = this.settings.voiceLiveModel;
    const prevVoiceName = this.settings.voiceName;
    if (selLiveModel?.value) this.settings.voiceLiveModel = selLiveModel.value;
    if (selVoiceName?.value) this.settings.voiceName = selVoiceName.value;
    if (chkAutoRun) this.settings.autoRunCode = chkAutoRun.checked;
    if (chkVision) this._setVisionQa(chkVision.checked);
    if (chkHumanMode) this.settings.humanConstructionMode = chkHumanMode.checked;
    if (selSpeed) this.settings.constructionSpeed = parseInt(selSpeed.value, 10) || 130;

    this._normalizeProviderAndModels();
    if (
      this.liveVoiceCoordinator?.isActive &&
      (this.settings.voiceLang !== prevVoiceLang || this.settings.voiceLiveModel !== prevLiveModel || this.settings.voiceName !== prevVoiceName
        || (this.settings.autoRunCode === false && this.liveVoiceCoordinator.actionMode === 'actions'))
    ) {
      this.liveVoiceCoordinator.endSession();
    }
    const inpByok = this.panel.querySelector('#settings-byok-key');
    if (inpByok) {
      const typed = String(inpByok.value || '').trim();
      if (!this.isLocalOnlyMode() && typed && (this.settings.provider === 'gemini' || this.settings.provider === 'openai' || this.settings.provider === 'anthropic')) {
        this._setByokKey(this.settings.provider, typed);
      }
      inpByok.value = '';
    }

    this._updateVisionQaToggleBtn();
    this._updateHumanModeToggleBtn();
    this._saveSettings();
    this._updateBadge();
    this.settingsModal.classList.add('hidden');

    this._addBotMessage(`✓ Đã lưu cài đặt AI. Chế độ hiện tại **${this.badge?.textContent || this.settings.provider}**.`);
  }

  // =========================================================================
  // MESSAGE STREAM & RENDERING
  // =========================================================================

  async addAttachedImages(files, options = {}) {
    const list = Array.from(files || []).filter(Boolean);
    if (list.length === 0) return { added: [], errors: [] };
    this._lastAttachmentError = null;
    const res = await this._intake.enqueueFiles(list, options);
    if (res.errors.length > 0) {
      const firstErr = res.errors[0];
      this._lastAttachmentError = firstErr;
      if (this.messageList) {
        this._addBotMessage(`⚠️ Không thể đính kèm ảnh (${this._escapeHTML(firstErr.name || 'file')}): ${firstErr.message}`);
      }
    }
    if (res.added.length > 0 && this.textarea) this.textarea.focus();
    return res;
  }

  async addAttachedImage(file, options = {}) {
    if (!file) return null;
    const res = await this.addAttachedImages([file], options);
    return res.added[0] || null;
  }

  async captureViewportAttachment(options = {}) {
    this._lastAttachmentError = null;
    const eng = options.engine || (typeof window !== 'undefined' ? window.engine : null);
    const added = await this._intake.enqueue((budget) => captureActiveViewportImage({
      engine: eng,
      cameraManager: options.cameraManager || (typeof window !== 'undefined' ? window.cameraManager : null),
      maxDim: options.maxDimension || 1280,
      maxDataUrlBytes: budget.maxDataUrlBytes,
    }));
    if (!added.ok) {
      if (added.cancelled) return added;
      this._lastAttachmentError = added;
      if (this.messageList) this._addBotMessage(`⚠️ Không thể chụp viewport 3D: ${added.message}`);
      return added;
    }
    if (this.textarea) this.textarea.focus();
    return { ok: true, item: added.item };
  }

  async openSceneReferencePicker(options = {}) {
    const sm = options.sceneManager || (typeof window !== 'undefined' ? window.sceneManager : null);
    const planes = listSceneReferencePlanes(sm);
    if (planes.length === 0) {
      const err = { ok: false, code: 'E_NOT_FOUND', message: 'Không có Reference Image Plane nào trong cảnh 3D.' };
      this._lastAttachmentError = err;
      if (this.messageList) this._addBotMessage(`ℹ️ ${err.message}`);
      return err;
    }
    if (options.planeId || planes.length === 1 || !this.sceneRefMenu) {
      const target = options.planeId
        ? planes.find((p) => p.id === options.planeId || p.name === options.planeId)
        : planes[0];
      if (!target) {
        return { ok: false, code: 'E_NOT_FOUND', message: `Không tìm thấy Reference Plane "${options.planeId}".` };
      }
      return this.attachSceneReferencePlane(target.mesh, options);
    }
    if (this.sceneRefMenu.style.display === 'flex') {
      this.sceneRefMenu.style.display = 'none';
      this.sceneRefMenu.innerHTML = '';
      return { ok: true, closed: true };
    }
    this.sceneRefMenu.style.display = 'flex';
    this.sceneRefMenu.innerHTML = planes.map((p) => `
      <button class="copilot-sceneref-option" data-plane-id="${this._escapeHTML(p.id)}" title="${this._escapeHTML(p.align)}">
        📌 ${this._escapeHTML(p.name)} (${this._escapeHTML(p.align)})
      </button>
    `).join('');
    this.sceneRefMenu.querySelectorAll('.copilot-sceneref-option').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = btn.getAttribute('data-plane-id');
        const found = planes.find((p) => p.id === pid);
        this.sceneRefMenu.style.display = 'none';
        this.sceneRefMenu.innerHTML = '';
        if (found) void this.attachSceneReferencePlane(found.mesh);
      });
    });
    return { ok: true, planes: planes.map(({ id, name, align, mode }) => ({ id, name, align, mode })) };
  }

  async attachSceneReferencePlane(mesh, options = {}) {
    this._lastAttachmentError = null;
    const added = await this._intake.enqueue((budget) => extractSceneReferenceImage(mesh, {
      ...options,
      maxDataUrlBytes: budget.maxDataUrlBytes,
    }));
    if (!added.ok) {
      if (added.cancelled) return added;
      this._lastAttachmentError = added;
      if (this.messageList) this._addBotMessage(`⚠️ Không thể lấy ảnh tham chiếu từ scene: ${added.message}`);
      return added;
    }
    if (this.textarea) this.textarea.focus();
    return { ok: true, item: added.item };
  }

  _closeActiveAnnotationOnly() {
    if (this._activeAnnotationOverlay) {
      const ov = this._activeAnnotationOverlay;
      this._activeAnnotationOverlay = null;
      try { ov.dispose?.(); } catch (_) {}
    }
  }

  async _pickVoiceShareSource(src, file = null, id = null) {
    try {
      if (src === 'viewport') {
        const eng = typeof window !== 'undefined' ? window.engine : null;
        const camMgr = typeof window !== 'undefined' ? window.cameraManager : null;
        const item = captureActiveViewportImage({ engine: eng, cameraManager: camMgr, maxDim: 1024, maxDataUrlBytes: 340_000 });
        return { ok: true, item, originalDataUrl: item.dataUrl, annotations: [] };
      }
      if (src === 'tray') {
        const intake = this._intake;
        if (intake.getPendingCount()) return { ok: false, code: 'E_BUSY', message: 'Chờ xử lý ảnh xong rồi chọn lại.' };
        const st = intake.getAnnotationState(id ?? (this.attachedImages.length === 1 ? this.attachedImages[0].id : null));
        if (!st) return { ok: false, code: 'E_NOT_FOUND', message: 'Chọn một ảnh có trong khay đính kèm Copilot.' };
        const isSourceCurrent = () => {
          const current = intake.getAnnotationState(st.item.id);
          return current?.item === st.item && current.revision === st.revision;
        };
        return { ok: true, ...st, isSourceCurrent };
      }
      if (src === 'scene_ref') {
        const planes = listSceneReferencePlanes(window.sceneManager);
        const plane = id == null && planes.length === 1 ? planes[0] : planes.find((p) => p.id === id);
        if (!plane) return { ok: false, code: 'E_NOT_FOUND', message: 'Chọn một Reference Image Plane có trong cảnh 3D.' };
        const sm = window.sceneManager, epoch = sm._sceneEpoch;
        const source = () => plane.mesh.material?.map?.image || plane.mesh.userData.imageSrc;
        const image = source();
        const isSourceCurrent = () => sm === window.sceneManager && sm._sceneEpoch === epoch && image === source()
          && listSceneReferencePlanes(sm).some((p) => p.id === plane.id && p.mesh === plane.mesh);
        const watchSource = (validate) => sm.on('objectRemoved', validate);
        const item = await extractSceneReferenceImage(plane.mesh, { maxDim: 1024, maxDataUrlBytes: 340_000 });
        return { ok: true, item, isSourceCurrent, watchSource };
      }
      if (src === 'file' && file) {
        const item = await normalizeImageFile(file, { role: 'reference', source: 'voice_share_file', maxDim: 1024, maxDataUrlBytes: 340_000 });
        return { ok: true, item, originalDataUrl: item.dataUrl, annotations: [] };
      }
      return { ok: false, code: 'E_INVALID_ARG', message: 'Nguồn ảnh không hợp lệ.' };
    } catch (err) {
      return { ok: false, code: err?.code || 'E_INVALID_IMAGE', message: err?.message || 'Không thể lấy ảnh chia sẻ.' };
    }
  }

  annotateAttachedImage(id, returnFocusEl = null) {
    const state = this._intake?.getAnnotationState?.(id);
    if (!state?.item) return null;
    this._closeActiveAnnotationOnly();
    const ov = openAnnotationOverlay({
      item: state.item,
      baseItem: state.baseItem,
      resolveFocus: () => Array.from(this.attachmentsTray.querySelectorAll('.copilot-thumb-annotate'))
        .find((btn) => btn.dataset.id === String(id)),
      originalDataUrl: state.originalDataUrl,
      initialAnnotations: state.annotations,
      returnFocusEl,
      onApply: ({ annotations, annotatedItem, originalDataUrl }) => {
        const res = this._intake.updateAnnotatedItem(id, {
          annotatedItem,
          annotations,
          originalDataUrl,
          expectedRevision: state.revision,
        });
        if (!res.ok) {
          this._lastAttachmentError = res;
          if (this.messageList) this._addBotMessage(`⚠️ ${res.message}`);
          return false;
        }
        if (this._activeAnnotationOverlay === ov) this._activeAnnotationOverlay = null;
        return true;
      },
      onCancel: () => { if (this._activeAnnotationOverlay === ov) this._activeAnnotationOverlay = null; },
    });
    this._activeAnnotationOverlay = ov;
    return ov;
  }

  setAttachmentRole(id, role) {
    const normalized = normalizeAttachmentRole(role);
    if (this._intake?.setRole?.(id, normalized)) return true;
    const found = (this.attachedImages || []).find((item) => item.id === id);
    if (!found) return false;
    found.role = normalized;
    this._renderAttachmentsTray();
    return true;
  }

  removeAttachedImage(id) {
    if (this._intake?.remove?.(id)) return true;
    const before = (this.attachedImages || []).length;
    this.attachedImages = (this.attachedImages || []).filter((item) => item.id !== id);
    if (this.attachedImages.length !== before) {
      this._renderAttachmentsTray();
      return true;
    }
    return false;
  }

  _renderAttachmentsTray() {
    if (!this.attachmentsTray) return;
    const items = Array.isArray(this.attachedImages) ? this.attachedImages : [];
    const pending = this._pendingAttachmentCount || 0;
    if (items.length === 0 && pending === 0) {
      this.attachmentsTray.style.display = 'none';
      this.attachmentsTray.innerHTML = '';
      return;
    }

    const totalBytes = items.reduce((sum, img) => sum + (Number(img.dataUrlBytes || img.size || img.byteLength) || 0), 0);
    const totalKb = Math.round(totalBytes / 1024);
    const targetMb = (TARGET_TURN_IMAGES_BYTES / (1024 * 1024)).toFixed(2);
    const overBudget = totalBytes > TARGET_TURN_IMAGES_BYTES;
    const budgetHtml = `
      <span class="copilot-tray-budget${overBudget ? ' over-budget' : ''}" id="copilot-tray-budget">
        ${items.length}/${MAX_USER_ATTACHMENTS_PER_TURN} ảnh · ${totalKb} KB / ${targetMb} MB${pending > 0 ? ` · ⏳ +${pending}` : ''}
      </span>
    `;

    this.attachmentsTray.style.display = 'flex';
    this.attachmentsTray.innerHTML = budgetHtml + items.map((img) => {
      const safeName = this._escapeHTML(img.name || 'image.png');
      const safeId = this._escapeHTML(img.id);
      const safeSrc = SAFE_DATA_IMAGE_RE.test(String(img.dataUrl || '')) ? img.dataUrl : '';
      const role = normalizeAttachmentRole(img.role);
      const dimText = img.width && img.height ? `${img.width}×${img.height}` : '';
      const wireBytes = Number(img.dataUrlBytes || img.size || img.byteLength);
      const kbText = Number.isFinite(wireBytes) && wireBytes > 0 ? `${Math.max(1, Math.round(wireBytes / 1024))}KB` : '';
      const metaText = [dimText, kbText].filter(Boolean).join(' · ');
      const optionsHtml = ATTACHMENT_ROLES.map((r) => {
        const meta = ATTACHMENT_ROLE_META[r];
        const sel = r === role ? ' selected' : '';
        return `<option value="${r}"${sel}>${this._escapeHTML(meta?.label || r)}</option>`;
      }).join('');
      return `
      <div class="copilot-img-chip" data-id="${safeId}" data-role="${this._escapeHTML(role)}">
        ${safeSrc ? `<img src="${safeSrc}" class="copilot-thumb-img" alt="${safeName}" />` : ''}
        <span class="copilot-thumb-name" title="${safeName}">${safeName}</span>
        ${metaText ? `<span class="copilot-thumb-meta">${this._escapeHTML(metaText)}</span>` : ''}
        <button type="button" class="copilot-thumb-annotate" data-id="${safeId}" title="Chú thích ảnh / Annotate">✏️${img.annotationSummary?.count ? img.annotationSummary.count : ''}</button>
        <select class="copilot-thumb-role" data-id="${safeId}" title="Visual input role">${optionsHtml}</select>
        <button class="copilot-thumb-remove" data-id="${safeId}" title="Remove attached image">✕</button>
      </div>
    `;
    }).join('');

    this.attachmentsTray.querySelectorAll('.copilot-thumb-annotate').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const id = e.currentTarget.getAttribute('data-id');
        this.annotateAttachedImage(id, e.currentTarget);
      });
    });

    this.attachmentsTray.querySelectorAll('.copilot-thumb-role').forEach((sel) => {
      sel.addEventListener('change', (e) => {
        const id = e.currentTarget.getAttribute('data-id');
        this.setAttachmentRole(id, e.currentTarget.value);
      });
    });

    this.attachmentsTray.querySelectorAll('.copilot-thumb-remove').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const id = e.currentTarget.getAttribute('data-id');
        this.removeAttachedImage(id);
      });
    });
  }

  async placeImageAsReferencePlane(dataUrl, width = 4, options = {}) {
    this._lastPlacementError = null;
    if (typeof window === 'undefined' && !options.scene && !options.sceneManager) return null;
    const policy = resolveCopilotExecutionPolicy(this);
    if (policy.readOnly) {
      this._lastPlacementError = {
        code: 'E_PERMISSION',
        message: 'Chế độ chỉ đọc (autoRunCode=false): không được phép chèn Reference Image Plane vào cảnh 3D.',
      };
      if (this.messageList) this._addBotMessage(`🔒 ${this._lastPlacementError.message}`);
      return null;
    }
    const imgCheck = validateImageDataUrl(dataUrl, { requireSignature: true });
    if (!imgCheck.ok) {
      this._lastPlacementError = { code: imgCheck.code, message: imgCheck.message };
      if (this.messageList) this._addBotMessage(`⚠️ Không thể đặt ảnh tham chiếu: ${imgCheck.message}`);
      return null;
    }

    const sm = options.sceneManager || (typeof window !== 'undefined' ? window.sceneManager : null);
    const scene = options.scene || sm?.scene || (typeof window !== 'undefined' ? (window.scene || window.engine?.scene) : null);
    if (!scene) return null;

    const align = options.align || alignForAttachmentRole(options.role);
    const startEpoch = sm?._sceneEpoch ?? 0;
    const startConvEpoch = this._conversationEpoch || 0;

    try {
      const loaded = await loadImageTexture({
        src: dataUrl,
        pixelWidth: options.widthPx || null,
        pixelHeight: options.heightPx || null,
      });

      const currentPolicy = resolveCopilotExecutionPolicy(this);
      const epochChanged = (sm?._sceneEpoch ?? 0) !== startEpoch || (this._conversationEpoch || 0) !== startConvEpoch;
      if (this._disposed || options.signal?.aborted || currentPolicy.readOnly || epochChanged) {
        try { loaded.texture?.dispose?.(); } catch (_) {}
        this._lastPlacementError = {
          code: currentPolicy.readOnly ? 'E_PERMISSION' : 'E_CANCELLED',
          message: currentPolicy.readOnly
            ? 'Đã hủy chèn Reference Image Plane vì Copilot chuyển sang chế độ chỉ đọc.'
            : 'Đã hủy chèn Reference Image Plane vì cảnh 3D đã thay đổi trong lúc tải ảnh.',
        };
        return null;
      }

      const mesh = await createImageObject({
        texture: loaded.texture,
        src: dataUrl,
        pixelWidth: loaded.pixelWidth,
        pixelHeight: loaded.pixelHeight,
        name: options.name || null,
        width,
        mode: options.mode || 'reference',
        opacity: options.opacity ?? 0.88,
        align,
        camera: options.camera || (typeof window !== 'undefined' ? window.engine?.camera : null) || null,
        sceneManager: sm,
        scene,
        recordHistory: true,
        selectAfter: options.selectAfter ?? true,
      });
      if (this.messageList) {
        this._addBotMessage(`📌 Placed image into 3D Viewport as a **Reference Image Plane** (\`${mesh.name}\`, align: \`${align}\`). Use Move (G), Rotate (R), Scale (S), or the Inspector Image Properties panel to adjust!`);
      }
      return mesh;
    } catch (err) {
      this._lastPlacementError = { code: 'E_INTERNAL', message: err?.message || String(err) };
      if (this.messageList) this._addBotMessage(`⚠️ Could not place reference image: ${err.message}`);
      return null;
    }
  }

  _addUserMessage(text, attachedImages = []) {
    const msg = document.createElement('div');
    msg.className = 'copilot-msg user';

    let imagesHtml = '';
    if (attachedImages && attachedImages.length > 0) {
      imagesHtml = `<div class="copilot-msg-images">` + attachedImages.map(img => {
        const safeSrc = SAFE_DATA_IMAGE_RE.test(String(img.dataUrl || '')) ? img.dataUrl : '';
        return `
        <div class="copilot-msg-image-wrap">
          ${safeSrc ? `<img src="${safeSrc}" alt="${this._escapeHTML(img.name)}" class="copilot-chat-img" />` : ''}
          <button class="copilot-btn-ref-plane" data-src="${this._escapeHTML(img.id)}">📌 Place in 3D Viewport</button>
        </div>
      `;
      }).join('') + `</div>`;
    }

    msg.innerHTML = `
      <div class="copilot-msg-bubble">
        ${imagesHtml}
        ${this._escapeHTML(text)}
      </div>
    `;

    // Bind reference plane buttons in user message (scoped to current conversation epoch)
    const msgConvEpoch = this._conversationEpoch || 0;
    msg.querySelectorAll('.copilot-btn-ref-plane').forEach(btn => {
      btn.addEventListener('click', (e) => {
        if (e.currentTarget.disabled || (this._conversationEpoch || 0) !== msgConvEpoch) return;
        const id = e.currentTarget.getAttribute('data-src');
        const targetImg = attachedImages.find(i => i.id === id);
        if (targetImg) {
          void this.placeImageAsReferencePlane(targetImg.dataUrl, 4, {
            role: targetImg.role,
            name: targetImg.name ? `Ref_${String(targetImg.name).replace(/\.[^.]+$/, '')}` : null,
            widthPx: targetImg.width || null,
            heightPx: targetImg.height || null,
          });
        }
      });
    });

    this.messageList.appendChild(msg);
    this._scrollToBottom();
    return msg;
  }

  _mountComparisonCard(bubbleEl, comparison) {
    if (!bubbleEl || !comparison || !shouldRenderComparisonCard(comparison.status)) return null;
    if (typeof document === 'undefined') return null;
    this._activeComparisonCard?.dispose();
    this._activeComparisonCard = null;
    let previewHandle = null;
    if (comparison.status === 'IMPROVED_ACCEPTED' && comparison._beforeDataUrl && comparison._afterDataUrl) {
      previewHandle = this._getComparisonStore().setActivePair({
        beforeDataUrl: comparison._beforeDataUrl,
        afterDataUrl: comparison._afterDataUrl,
        width: comparison._previewWidth || 1024,
        height: comparison._previewHeight || 1024,
        sceneEpoch: comparison.sceneEpoch ?? 0,
      });
    }
    const win = typeof window !== 'undefined' ? window : null;
    const isDsl = comparison.kind === 'dsl';
    const expectedTxId = comparison.committedTxId || null;
    const expectedDslCmd = comparison._dslCommand || null;
    const cardSceneEpoch = comparison.sceneEpoch ?? (win?.sceneManager?._sceneEpoch ?? 0);

    const checkRevertState = () => {
      const sm = win?.sceneManager;
      if (!sm || (sm._sceneEpoch ?? 0) !== cardSceneEpoch) {
        return { canRevert: false, reverted: false, hint: 'Cảnh đã thay đổi.' };
      }
      if (resolveCopilotExecutionPolicy(this).readOnly) {
        return { canRevert: false, reverted: false, hint: 'Chế độ chỉ đọc không cho phép hoàn tác.' };
      }
      const stack = Array.isArray(sm.undoStack) ? sm.undoStack : [];
      const redo = Array.isArray(sm.redoStack) ? sm.redoStack : [];
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      const redoTop = redo.length > 0 ? redo[redo.length - 1] : null;
      if (isDsl) {
        if (!expectedDslCmd) return { canRevert: false, reverted: false, hint: 'Không có thao tác để hoàn tác.' };
        if (top === expectedDslCmd && this._lastDslSelfCorrection?.command === expectedDslCmd) {
          const drift = this._lastDslSelfCorrection.checkUndoDrift?.();
          if (drift?.drifted) return { canRevert: false, reverted: false, hint: 'Đối tượng đã được chỉnh thủ công — không hoàn tác tự động.' };
          return { canRevert: true, reverted: false };
        }
        if (redoTop === expectedDslCmd) return { canRevert: false, reverted: true, hint: 'Đã hoàn tác — nhấn Ctrl+Y để làm lại (Redo).' };
        return { canRevert: false, reverted: false, hint: 'Lịch sử đã thay đổi — dùng Ctrl+Z thủ công.' };
      }
      if (!expectedTxId) return { canRevert: false, reverted: false, hint: 'Không có giao dịch để hoàn tác.' };
      if (top && top.isAgentCommand === true && String(top.txId || '') === expectedTxId && this._lastSelfCorrectionTrace?.committedTxIds?.[0] === expectedTxId) {
        if (typeof top.checkUndoConflict === 'function' && top.checkUndoConflict()?.conflict) {
          return { canRevert: false, reverted: false, hint: 'Trục AI chỉnh đã bị sửa thủ công — không hoàn tác tự động.' };
        }
        return { canRevert: true, reverted: false };
      }
      if (redoTop && redoTop.isAgentCommand === true && String(redoTop.txId || '') === expectedTxId) {
        return { canRevert: false, reverted: true, hint: 'Đã hoàn tác — nhấn Ctrl+Y để làm lại (Redo).' };
      }
      return { canRevert: false, reverted: false, hint: 'Lịch sử đã thay đổi — dùng Ctrl+Z thủ công.' };
    };

    const onRevert = isDsl
      ? () => this.revertLastDslSelfCorrection()
      : () => this.undoLastSelfCorrection();

    const cardCtrl = createComparisonCardElement({
      data: comparison,
      previewHandle,
      onRevert,
      checkRevertState,
    });
    if (!cardCtrl) return null;
    // Only the current card owns a command. Restore its receipt on an actual
    // Redo of that command, never on an unrelated change at the same depth.
    const sm = win?.sceneManager;
    const receipt = isDsl ? this._lastDslSelfCorrection : this._lastSelfCorrectionTrace;
    const turnTrace = this._lastAgentTurnTrace;
    const offHistory = sm?.on?.('historyChanged', ({ action, command } = {}) => {
      if (action === 'redo' && receipt && (sm._sceneEpoch ?? 0) === cardSceneEpoch) {
        if (isDsl && command === expectedDslCmd && receipt.command === command) {
          this._lastDslSelfCorrection = receipt;
        } else if (!isDsl && command?.isAgentCommand && command.txId === expectedTxId
            && receipt.committedTxIds?.[0] === expectedTxId) {
          this._lastSelfCorrectionTrace = receipt;
          if (turnTrace?.committedTxIds?.at(-1) === expectedTxId) this._lastAgentTurnTrace = turnTrace;
        }
      }
      cardCtrl.syncRevertAvailability();
    });
    const offScene = sm?.on?.('sceneInvalidated', () => this._clearComparisonCards('scene_invalidated'));
    this._activeComparisonCard = {
      dispose() {
        offHistory?.();
        offScene?.();
        cardCtrl.dispose();
      },
    };
    bubbleEl.appendChild(cardCtrl.element);
    cardCtrl.syncRevertAvailability();
    return cardCtrl;
  }

  _addBotMessage(text, code = null, options = null) {
    const msg = document.createElement('div');
    msg.className = 'copilot-msg bot';

    let html = `<div class="copilot-msg-bubble">`;
    if (options?.sourceBadge) {
      const badgeCls = options.sourceKind === 'local'
        ? 'background:rgba(0,206,201,0.18);color:#2ce6e0;border:1px solid rgba(44,230,224,0.42);'
        : 'background:rgba(243,156,18,0.18);color:#ffbe55;border:1px solid rgba(255,190,85,0.42);';
      html += `<div style="margin-bottom:6px;"><span class="copilot-source-badge" data-ai-origin="${this._escapeHTML(options.sourceKind || 'cloud')}" style="display:inline-flex;align-items:center;gap:4px;font-size:10px;font-weight:500;padding:2px 8px;border-radius:10px;${badgeCls}">${this._escapeHTML(options.sourceBadge)}</span></div>`;
    }
    html += `${this._formatMarkdown(text)}`;

    if (code) {
      html += `
        <div class="copilot-code-block">
          <div class="copilot-code-header">
            <span>JavaScript (studio.* DSL)</span>
            <div class="copilot-code-actions">
              <button class="copilot-code-btn refine-btn" title="Chụp viewport 3D hiện tại và nhờ AI soi ảnh tự nâng cấp chi tiết (Vision Critique)">🎨 Vision Refine</button>
              <button class="copilot-code-btn copy-btn" title="Copy code">Copy</button>
              <button class="copilot-code-btn run-btn" title="Re-run code in 3D Viewport">▶ Run</button>
            </div>
          </div>
          <pre class="copilot-code-pre"><code>${this._escapeHTML(code)}</code></pre>
        </div>
      `;
    }

    html += `</div>`;
    msg.innerHTML = html;

    if (code) {
      const copyBtn = msg.querySelector('.copy-btn');
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText?.(code)?.catch?.(() => {});
        copyBtn.textContent = 'Copied!';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
      });

      const refineBtn = msg.querySelector('.refine-btn');
      if (refineBtn) {
        refineBtn.addEventListener('click', async () => {
          if (this.isGenerating) return;
          const origPrompt = this._lastHeroPrompt || 'Nâng cấp độ chi tiết kiến trúc/hình khối, vật liệu PBR và ánh sáng của mô hình hiện tại';
          await this._runInteractiveVisionRefine(origPrompt, code);
        });
      }

      const runBtn = msg.querySelector('.run-btn');
      runBtn.addEventListener('click', async () => {
        await this.executeGeneratedCode(code);
      });
    }

    if (options?.comparison) {
      const bubble = msg.querySelector('.copilot-msg-bubble');
      this._mountComparisonCard(bubble, options.comparison);
    }

    this.messageList.appendChild(msg);
    this._scrollToBottom();
  }

  _sanitizeHudHtml(raw) {
    return escapeHtml(String(raw ?? ''))
      .replace(/&lt;(\/?(?:b|strong|code|em))&gt;/gi, '<$1>')
      .replace(/&lt;br\s*\/?&gt;/gi, '<br>');
  }

  _showThinking(initialText = 'Connecting to AI...') {
    this._hideThinking();
    this.thinkingEl = document.createElement('div');
    this.thinkingEl.className = 'copilot-thinking-box';
    this.thinkingEl.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
        <div style="display: flex; align-items: center; gap: 8px;">
          <div class="thinking-spinner" style="width: 14px; height: 14px; border: 2px solid #00cec9; border-top-color: transparent; border-radius: 50%; animation: spin 0.8s linear infinite;"></div>
          <span style="font-size: 12px; font-weight: 600; color: #00cec9;">AI Copilot Processing Live</span>
        </div>
        <span class="thinking-timer" style="font-size: 11px; color: #888; font-family: monospace;">0.0s</span>
      </div>
      <div class="thinking-status-text" style="font-size: 12px; color: #f1f2f6; line-height: 1.45; font-weight: 500;">
        ${this._sanitizeHudHtml(initialText)}
      </div>
      <div style="width: 100%; height: 4px; background: #14171c; border-radius: 2px; margin-top: 10px; overflow: hidden;">
        <div class="thinking-progress-bar" style="width: 25%; height: 100%; background: linear-gradient(90deg, #0984e3, #00cec9, #2ecc71); transition: width 0.3s ease;"></div>
      </div>
    `;
    this.messageList.appendChild(this.thinkingEl);
    this._scrollToBottom();

    this._thinkingStartTime = performance.now();
    if (this._thinkingTimerInterval) clearInterval(this._thinkingTimerInterval);
    this._thinkingTimerInterval = setInterval(() => {
      if (!this.thinkingEl) {
        clearInterval(this._thinkingTimerInterval);
        return;
      }
      const elapsed = ((performance.now() - this._thinkingStartTime) / 1000).toFixed(1);
      const timerEl = this.thinkingEl.querySelector('.thinking-timer');
      if (timerEl) timerEl.textContent = `${elapsed}s`;
    }, 100);
  }

  _updateThinkingStep(stepHtml, percent = null) {
    if (!this.thinkingEl) {
      this._showThinking(stepHtml);
      return;
    }
    const textEl = this.thinkingEl.querySelector('.thinking-status-text');
    if (textEl) {
      textEl.innerHTML = this._sanitizeHudHtml(stepHtml);
    }
    if (percent !== null) {
      const barEl = this.thinkingEl.querySelector('.thinking-progress-bar');
      if (barEl) barEl.style.width = `${Math.min(100, Math.max(5, percent))}%`;
    }
    this._scrollToBottom();
  }

  _hideThinking() {
    if (this._thinkingTimerInterval) {
      clearInterval(this._thinkingTimerInterval);
      this._thinkingTimerInterval = null;
    }
    if (this.thinkingEl && this.thinkingEl.parentNode) {
      this.thinkingEl.parentNode.removeChild(this.thinkingEl);
      this.thinkingEl = null;
    }
  }

  _destroyLiveStreamBubble() {
    if (this._activeStreamController) {
      try {
        this._activeStreamController.destroy();
      } catch (_) {}
      this._activeStreamController = null;
    }
  }

  _createStreamUiController(turn = null) {
    if (!turn || turn.isActive()) {
      this._destroyLiveStreamBubble();
    }
    let prose = '';
    let isThinking = false;
    let inCode = false;
    let codeLines = 0;
    let streamModel = '';
    let el = null;
    let statusIconEl = null;
    let statusTextEl = null;
    let modelEl = null;
    let proseEl = null;
    let codeBadgeEl = null;
    let rafId = null;
    let destroyed = false;
    const isOwnerActive = () => !destroyed && (!turn || turn.isActive());

    const renderNow = () => {
      rafId = null;
      if (!isOwnerActive() || !this.messageList || typeof document === 'undefined') return;
      if (!el) {
        this._hideThinking();
        el = document.createElement('div');
        el.className = 'copilot-msg bot copilot-stream-msg';
        el.innerHTML = `
          <div class="copilot-msg-bubble copilot-stream-bubble">
            <div class="copilot-stream-status">
              <span class="copilot-stream-icon"></span>
              <span class="copilot-stream-status-text"></span>
              <span class="copilot-stream-model"></span>
            </div>
            <div class="copilot-stream-prose" hidden></div>
            <div class="copilot-stream-code-badge" hidden></div>
          </div>
        `;
        statusIconEl = el.querySelector('.copilot-stream-icon');
        statusTextEl = el.querySelector('.copilot-stream-status-text');
        modelEl = el.querySelector('.copilot-stream-model');
        proseEl = el.querySelector('.copilot-stream-prose');
        codeBadgeEl = el.querySelector('.copilot-stream-code-badge');
        this.messageList.appendChild(el);
      }

      if (inCode) {
        if (statusIconEl) statusIconEl.innerHTML = iconSvg('layers', { size: 13 });
        if (statusTextEl) statusTextEl.textContent = 'Đang sinh mã 3D…';
        if (codeBadgeEl) {
          codeBadgeEl.hidden = false;
          codeBadgeEl.innerHTML = `${iconSvg('sliders', { size: 13 })} <span>Đang sinh mã 3D (<span class="copilot-stream-lines">${Number(codeLines) || 0}</span> dòng)…</span>`;
        }
      } else if (isThinking) {
        if (statusIconEl) statusIconEl.innerHTML = '<span class="copilot-stream-spinner" aria-hidden="true"></span>';
        if (statusTextEl) statusTextEl.textContent = 'Đang phân tích yêu cầu…';
        if (codeBadgeEl) codeBadgeEl.hidden = true;
      } else {
        if (statusIconEl) statusIconEl.innerHTML = iconSvg('sparkles', { size: 13 });
        if (statusTextEl) statusTextEl.textContent = 'Đang phản hồi…';
        if (codeBadgeEl && codeLines <= 0) codeBadgeEl.hidden = true;
      }

      if (modelEl && streamModel) {
        modelEl.textContent = streamModel;
      }

      if (proseEl) {
        if (prose) {
          proseEl.hidden = false;
          proseEl.innerHTML = this._formatMarkdown(prose);
        } else {
          proseEl.hidden = true;
        }
      }

      this._scrollToBottom();
    };

    const scheduleRender = () => {
      if (!isOwnerActive()) return;
      if (typeof requestAnimationFrame === 'function') {
        if (rafId === null) {
          rafId = requestAnimationFrame(renderNow);
        }
      } else {
        renderNow();
      }
    };

    const controller = {
      hooks: {
        onTextDelta: (delta) => {
          if (!delta || !isOwnerActive()) return;
          isThinking = false;
          inCode = false;
          prose += delta;
          scheduleRender();
        },
        onThinkingState: (thinking) => {
          if (!isOwnerActive()) return;
          isThinking = Boolean(thinking);
          if (isThinking) {
            scheduleRender();
          } else if (el) {
            scheduleRender();
          }
        },
        onCodeProgress: (lines) => {
          if (!isOwnerActive()) return;
          isThinking = false;
          inCode = true;
          codeLines = Math.max(codeLines, Number(lines) || 0);
          scheduleRender();
        },
        onModel: (model) => {
          if (model && isOwnerActive()) {
            streamModel = String(model);
            if (el) scheduleRender();
          }
        },
      },
      destroy: () => {
        destroyed = true;
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
        }
        rafId = null;
        if (el && el.parentNode) {
          el.parentNode.removeChild(el);
        } else if (el && typeof el.remove === 'function') {
          el.remove();
        }
        el = null;
        if (this._activeStreamController === controller) {
          this._activeStreamController = null;
        }
      },
    };

    if (!turn || turn.isActive()) {
      this._activeStreamController = controller;
    }
    return controller;
  }

  _scrollToBottom() {
    this.messageList.scrollTop = this.messageList.scrollHeight;
  }

  _escapeHTML(str) {
    return str.replace(/[&<>'"]/g, 
      tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
    );
  }

  _formatMarkdown(text) {
    let out = this._escapeHTML(String(text || ''));
    // Preserve fenced code blocks as read-only <pre> blocks before inline markdown passes
    const fencedBlocks = [];
    out = out.replace(/```[\w-]*\r?\n([\s\S]*?)```/g, (_, body) => {
      const idx = fencedBlocks.length;
      fencedBlocks.push(`<pre class="copilot-md-pre" style="margin:6px 0;padding:7px 9px;background:#16191d;border:1px solid rgba(255,255,255,0.1);border-radius:6px;overflow-x:auto;font-size:11px;line-height:1.45;color:#dbe7ff;"><code>${body.replace(/\r?\n$/, '')}</code></pre>`);
      return `\u0000FENCED_${idx}\u0000`;
    });
    // Blockquotes (escaped `&gt;` at start of line)
    out = out.replace(/^&gt;\s?(.*)$/gm, '<blockquote>$1</blockquote>');
    // Headings
    out = out.replace(/^###\s+(.*)$/gm, '<strong style="color:#feca57;">$1</strong>');
    // Bold
    out = out.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
    // Italic
    out = out.replace(/\*(.*?)\*/g, '<em>$1</em>');
    // Inline code
    out = out.replace(/`([^`]+)`/g, '<code style="background:#16191d;padding:2px 5px;border-radius:3px;color:#74b9ff;border:1px solid rgba(255,255,255,0.08);">$1</code>');
    // Clean blockquote line joins & remaining newlines
    out = out.replace(/<\/blockquote>\n+/g, '</blockquote>');
    out = out.replace(/\n/g, '<br/>');
    out = out.replace(/\u0000FENCED_(\d+)\u0000(<br\/>)?/g, (_, i) => fencedBlocks[Number(i)] || '');
    return out;
  }

  // =========================================================================
  // SUBMISSION & CODE GENERATION
  // =========================================================================

  async sendPrompt(text) {
    if (this.textarea) {
      this.textarea.value = text;
      return await this.handleUserSubmit();
    }
    return { ok: false, error: 'AI Copilot input unavailable', explanation: null, code: null };
  }

  /**
   * Reverts every scene transaction committed by the most recent structured Agent turn.
   * Fails closed while generating, when autoRunCode=false (read-only), or when already undone.
   */
  async undoLastAgentTurn() {
    if (this._undoingAgentTurn) {
      return { ok: false, code: 'E_BUSY', error: 'Đang thực hiện hoàn tác lượt Agent trước đó.', undoneSteps: 0 };
    }
    const trace = this._lastAgentTurnTrace || null;
    const execPolicy = resolveCopilotExecutionPolicy(this);
    const orchestrator = this.__agentToolBridge?.orchestrator || null;
    this._undoingAgentTurn = true;
    try {
      const res = orchestrator
        ? await orchestrator.undoTurn(trace)
        : await undoAgentTurnTrace({
            trace,
            commandRegistry: typeof window !== 'undefined' ? window.commandRegistry || null : null,
            agent: typeof window !== 'undefined' ? window.agent || null : null,
            execPolicy,
            isGenerating: Boolean(this.isGenerating),
          });
      if (res.ok) {
        this._lastAgentTurnTrace = null;
      }
      if (res.ok) this._lastSelfCorrectionTrace = null;
      return res;
    } finally {
      this._undoingAgentTurn = false;
    }
  }

  /**
   * Reverts ONLY the most recent accepted bounded self-correction transaction (Track 4.10B).
   * Preserves the primary AI turn and any unrelated user history; fails closed on readOnly/busy/drift.
   */
  async undoLastSelfCorrection() {
    if (this._undoingAgentTurn) {
      return { ok: false, code: 'E_BUSY', error: 'Đang thực hiện hoàn tác trước đó.', undoneSteps: 0 };
    }
    const trace = this._lastSelfCorrectionTrace || null;
    const execPolicy = resolveCopilotExecutionPolicy(this);
    const win = typeof window !== 'undefined' ? window : null;
    this._undoingAgentTurn = true;
    try {
      const res = await undoAgentTurnTrace({
        trace,
        commandRegistry: win?.commandRegistry || null,
        agent: win?.agent || null,
        execPolicy,
        isGenerating: Boolean(this.isGenerating),
      });
      if (res.ok) {
        const undoneId = trace?.committedTxIds?.[0] || null;
        this._lastSelfCorrectionTrace = null;
        if (undoneId && this._lastAgentTurnTrace && Array.isArray(this._lastAgentTurnTrace.committedTxIds)) {
          const remaining = this._lastAgentTurnTrace.committedTxIds.filter((id) => id !== undoneId);
          this._lastAgentTurnTrace = remaining.length > 0
            ? {
                ...this._lastAgentTurnTrace,
                committedTxIds: remaining,
                undoSteps: remaining.length,
                undoDepthAfter: res.undoDepthAfter ?? this._lastAgentTurnTrace.undoDepthAfter,
                canUndo: true,
              }
            : null;
        }
      }
      return res;
    } finally {
      this._undoingAgentTurn = false;
    }
  }

  /**
   * Reverts ONLY the most recent accepted DSL Vision Refine Pass 2 batch (Track 4.10C).
   * Fail-closed on readOnly, busy, active TX/batch, sceneEpoch mismatch, stack drift,
   * OR direct post-commit edits to any touched object/material property (without whole-scene snapshot).
   */
  async revertLastDslSelfCorrection() {
    if (this._undoingAgentTurn || this.isGenerating) {
      return { ok: false, code: 'E_BUSY', error: 'Không thể hoàn tác khi AI hoặc thao tác khác đang chạy.', undoneSteps: 0 };
    }
    if (resolveCopilotExecutionPolicy(this).readOnly) {
      return { ok: false, code: 'E_PERMISSION', error: 'Chế độ chỉ đọc (autoRunCode tắt) không cho phép hoàn tác cảnh.', undoneSteps: 0 };
    }
    const rec = this._lastDslSelfCorrection || null;
    if (!rec?.command) {
      return { ok: false, code: 'E_NOTHING_TO_UNDO', error: 'Không có bước Vision Refine Pass 2 nào để hoàn tác.', undoneSteps: 0 };
    }
    const win = typeof window !== 'undefined' ? window : null;
    const sm = win?.sceneManager || null;
    const ag = win?.agent || null;
    if (!sm || !Array.isArray(sm.undoStack)) {
      return { ok: false, code: 'E_HISTORY_DRIFT', error: 'SceneManager không khả dụng để xác minh lịch sử Undo.', undoneSteps: 0 };
    }
    if (ag?._tx?.open || sm._isCapturingCommands?.() || (Array.isArray(sm._batchStack) && sm._batchStack.length > 0)) {
      return { ok: false, code: 'E_BUSY', error: 'Đang có giao dịch cảnh khác hoạt động.', undoneSteps: 0 };
    }
    if ((sm._sceneEpoch ?? 0) !== rec.sceneEpoch) {
      this._lastDslSelfCorrection = null;
      return { ok: false, code: 'E_HISTORY_DRIFT', error: 'Cảnh đã bị thay thế sau Vision Refine.', undoneSteps: 0 };
    }
    const top = sm.undoStack.length > 0 ? sm.undoStack[sm.undoStack.length - 1] : null;
    if (top !== rec.command) {
      return { ok: false, code: 'E_HISTORY_DRIFT', error: 'Lịch sử Undo đã thay đổi sau Vision Refine; hãy dùng Ctrl+Z thủ công.', undoneSteps: 0 };
    }
    if (typeof rec.checkUndoDrift !== 'function') return { ok: false, code: 'E_HISTORY_DRIFT', undoneSteps: 0 };
    const drift = rec.checkUndoDrift();
    if (drift?.drifted) {
      return {
        ok: false,
        code: 'E_HISTORY_DRIFT',
        reason: drift.reason,
        error: 'Đối tượng đã được chỉnh sửa sau Vision Refine. Giữ nguyên cảnh để bảo toàn thay đổi của bạn.',
        undoneSteps: 0,
      };
    }
    this._undoingAgentTurn = true;
    try {
      const depthBefore = sm.undoStack.length;
      sm.undo();
      const depthAfter = sm.undoStack.length;
      const redoTop = Array.isArray(sm.redoStack) && sm.redoStack.length > 0 ? sm.redoStack[sm.redoStack.length - 1] : null;
      if (depthAfter !== depthBefore - 1 || redoTop !== rec.command) {
        return { ok: false, code: 'E_UNDO_BLOCKED', error: 'Hoàn tác bị chặn hoặc ngăn xếp Undo không dịch chuyển.', undoneSteps: 0 };
      }
      this._lastDslSelfCorrection = null;
      win?.engine?.markShadowDirty?.();
      win?.engine?.requestRender?.();
      if (win?.app?.outliner?.render) win.app.outliner.render();
      else if (win?.outliner?.render) win.outliner.render();
      win?.inspector?.updateObjectProperties?.();
      return { ok: true, undoneSteps: 1, undoDepthAfter: depthAfter };
    } finally {
      this._undoingAgentTurn = false;
    }
  }

  async handleUserSubmit() {
    const rawPrompt = this.textarea.value.trim();
    const currentImages = [...this.attachedImages];
    if (!rawPrompt && currentImages.length === 0) {
      return { ok: false, error: 'Empty prompt or generation already in progress', explanation: null, code: null };
    }
    const turn = this._turnController.beginTurn();
    if (!turn) {
      return { ok: false, error: 'Empty prompt or generation already in progress', explanation: null, code: null };
    }
    if (this.liveVoiceCoordinator?.isActive) this.liveVoiceCoordinator.endSession();
    // Revoke prior active Before/After Blob pair on new turn to bound RAM to 1 active pair
    this._clearComparisonCards('new_turn');
    // Invalidate any prior turn's undo trace as soon as a new turn is admitted
    // so subsequent code-gen, mixed, fallback, or aborted turns never leave a stale trace.
    this._lastAgentTurnTrace = null;
    const buildAbortedReturn = (err = null) => {
      const committedTxIds = Array.isArray(err?.committedTxIds)
        ? err.committedTxIds.map((id) => String(id)).filter(Boolean)
        : [];
      const partialSideEffects = Boolean(err?.partialSideEffects || committedTxIds.length > 0);
      return {
        ok: false,
        aborted: true,
        error: 'Aborted by user',
        explanation: null,
        code: null,
        executed: false,
        executionStatus: 'aborted',
        ...(partialSideEffects ? { partialSideEffects: true, committedTxIds } : {}),
      };
    };

    const promptText = rawPrompt || (currentImages.length > 0 ? "Build a 3D model matching this attached reference image." : "");

    // 0. Lệnh nội bộ `/skill [list|auto|<id>]` để xem/ghim nhanh kỹ năng Copilot (0 tốn token)
    if (currentImages.length === 0 && /^\/skills?(?:\s|$)/i.test(promptText)) {
      this.textarea.value = '';
      this.textarea.style.height = 'auto';
      this._addUserMessage(promptText, []);
      const arg = promptText.replace(/^\/skills?\s*/i, '').trim();
      if (!arg || /^list$/i.test(arg)) {
        const pinnedList = [...this.pinnedSkills];
        const lines = this.getSkills().map((s) => {
          const mark = pinnedList.includes(s.id) ? ' **(pinned)**' : '';
          return `- ${s.icon} \`${s.id}\`${mark} — ${s.summary}`;
        });
        this._addBotMessage(
          `🧩 **Hunger Copilot Skills** (Chế độ: **${pinnedList.length ? `Ghim ${pinnedList.join(', ')}` : 'Auto'}**):\n${lines.join('\n')}\n\nGõ \`/skill cad-modeling\` để ghim hoặc \`/skill auto\` để về tự động.`
        );
        this._turnController.finishTurn(turn);
        return { ok: true, explanation: 'Listed Copilot skills', code: null };
      }
      if (/^(auto|reset|clear)$/i.test(arg)) {
        this.setPinnedSkills([]);
        this._addBotMessage('✨ Đã chuyển kỹ năng Copilot về chế độ **Auto** (tự chọn theo yêu cầu & ảnh tham chiếu).');
        this._turnController.finishTurn(turn);
        return { ok: true, explanation: 'Copilot skills set to Auto', code: null };
      }
      const tokens = arg.split(/[\s,]+/).filter(Boolean);
      const validIds = tokens.map((t) => resolveCopilotSkillId(t)).filter(Boolean);
      if (validIds.length === 0) {
        this._addBotMessage(`⚠️ Không tìm thấy kỹ năng \`${arg}\`. Gõ \`/skill list\` để xem danh sách.`);
        this._turnController.finishTurn(turn);
        return { ok: false, error: 'Unknown skill', explanation: null, code: null };
      }
      const active = this.setPinnedSkills(validIds);
      this._addBotMessage(`📌 Đã ghim kỹ năng Copilot: **${active.join(', ')}** (gõ \`/skill auto\` để bỏ ghim).`);
      this._turnController.finishTurn(turn);
      return { ok: true, explanation: `Pinned skills: ${active.join(', ')}`, code: null };
    }

    // 1. Nếu người dùng gõ câu lệnh tiền tố Copilot ("Copilot ơi") không kèm nội dung
    if (currentImages.length === 0) {
      const wakeDecision = routeVoiceUtterance(promptText, { requireWakeWord: true });
      if (wakeDecision.target === 'copilot' && wakeDecision.wakeOnly) {
        this.textarea.value = '';
        this.textarea.style.height = 'auto';
        this._addUserMessage(promptText, []);
        this._addBotMessage('👋 **Copilot đây!** Hãy gõ hoặc nói yêu cầu dựng hình 3D của bạn.');
        this._turnController.finishTurn(turn);
        return { ok: true, explanation: 'Copilot ready', code: null };
      }
    }

    const effectivePrompt = (() => {
      if (currentImages.length > 0) return promptText;
      const d = routeVoiceUtterance(promptText, { requireWakeWord: true });
      return (d.target === 'copilot' && d.query) ? d.query : promptText;
    })();

    // Pre-network validation BEFORE clearing draft prompt or attached images.
    this._normalizeProviderAndModels();
    let routeDecision;
    let fallbackIdentity;
    let turnPlan;
    try {
      if ((this._pendingAttachmentCount || 0) > 0) {
        throw Object.assign(
          new Error('Ảnh đính kèm đang được xử lý, vui lòng chờ giây lát rồi gửi lại.'),
          { code: 'E_ATTACHMENTS_PENDING', category: 'validation', retryableSafe: false },
        );
      }
      const selectedLocalModel = String(this.settings.localAiModel || '').trim();
      const selectedLocalMeta = selectedLocalModel ? (this._localModelCatalog.get(this.settings.localAiPreset)?.get(selectedLocalModel) || null) : null;
      routeDecision = resolveRouteDecision({
        mode: this.getAiRoutingMode(),
        localEnabled: this.settings.localAiEnabled === true,
        presetId: this.settings.localAiPreset,
        model: selectedLocalModel,
        modelMeta: selectedLocalMeta,
        allowHybridCloudFallback: this.settings.allowHybridCloudFallback === true,
        hasImages: currentImages.length > 0,
        promptText: effectivePrompt,
      });
      if (routeDecision.backend === 'blocked') {
        throw Object.assign(
          new Error(routeDecision.errorMessage || 'Yêu cầu bị chặn bởi chính sách định tuyến AI hiện tại.'),
          { code: routeDecision.errorCode || 'E_LOCAL_UNAVAILABLE', category: 'policy', retryableSafe: false },
        );
      }
      if (routeDecision.backend === 'local') {
        turnPlan = this._createLocalTurnPlan(routeDecision);
        if (routeDecision.allowCloudFallback) fallbackIdentity = this._fallbackIdentity();
      } else {
        turnPlan = this._createTurnExecutionPlan(currentImages, null, { routeDecision });
        const previewMessages = this._buildOpenAIMessages(effectivePrompt, currentImages, { historyScope: 'cloud' });
        const imgCheck = validateChatMessageImages(previewMessages, { requireSignature: true });
        if (!imgCheck.ok) {
          throw Object.assign(new Error(imgCheck.message), {
            code: imgCheck.code,
            status: imgCheck.status,
            category: 'validation',
            retryableSafe: false,
          });
        }
        const previewBody = JSON.stringify({
          provider: turnPlan.provider,
          model: turnPlan.model,
          authMode: turnPlan.authMode,
          messages: previewMessages,
          temperature: 0.35,
          max_tokens: 12288,
          stream: true,
        });
        const bodyCheck = validateSerializedChatBody(previewBody);
        if (!bodyCheck.ok) {
          throw Object.assign(new Error(bodyCheck.message), {
            code: bodyCheck.code,
            status: bodyCheck.status,
            category: 'validation',
            retryableSafe: false,
          });
        }
      }
    } catch (planErr) {
      if (this._turnController.finishTurn(turn)) {
        this._activeAbortController = null;
        this._activeTurnPlan = null;
        this.isGenerating = false;
        if (this.sendBtn) this.sendBtn.disabled = false;
        if (this.stopBtn) this.stopBtn.hidden = true;
      }
      const cleanErr = redactSecrets(planErr?.message || 'Cấu hình AI không hợp lệ.');
      if (turn.isCurrent() || !this._turnController.hasActiveTurn()) {
        this._addBotMessage(`❌ **Không thể gửi yêu cầu AI**: ${cleanErr}`);
      }
      return {
        ok: false,
        error: cleanErr,
        code: planErr?.code || 'E_INVALID_ARG',
        draftPreserved: true,
        explanation: null,
        codeBlock: null,
        executed: false,
        executionStatus: 'failed',
      };
    }

    // Only clear draft & attachments after pre-network validation succeeds.
    this._closeActiveAnnotationOnly();
    let draftSnapshot = this._intake?.snapshotDraft?.() || null;
    this.textarea.value = '';
    this.textarea.style.height = 'auto';
    this._intake?.clear?.();
    this.attachedImages = [];
    this._renderAttachmentsTray();
    const userMsgEl = this._addUserMessage(promptText, currentImages);

    const turnsRef = this.conversationContext.turns;
    const startConvEpoch = this._conversationEpoch || 0;
    const isContextCurrent = () => (this._conversationEpoch || 0) === startConvEpoch && this.conversationContext.turns === turnsRef;
    const pendingTurn = createPendingUserTurn(effectivePrompt);
    this._lastExecutionError = null;

    this.isGenerating = true;
    this._activeTurnHasImages = currentImages.length > 0;
    this._userAborted = false;
    this._activeAbortController = turn.abortController;
    this._activeTurnPlan = null;
    this.sendBtn.disabled = true;
    if (this.stopBtn) this.stopBtn.hidden = false;
    turnPlan.turn = turn;
    turnPlan.signal = turn.signal;
    turn.setTurnPlan(turnPlan);
    this._activeTurnPlan = turnPlan;
    const isLocalRoute = turnPlan.routeScope === 'local';
    const localPreset = isLocalRoute ? resolveLoopbackPreset(turnPlan.routeDecision?.presetId) : null;
    const provName = isLocalRoute
      ? (localPreset?.label || 'Local Companion')
      : (AI_PROVIDER_CATALOG.providers[turnPlan.provider]?.displayName || turnPlan.provider);
    const modelTag = turnPlan.model;
    const activeSkills = isLocalRoute ? [] : this.selectSkills(effectivePrompt, { images: currentImages });
    const skillTag = activeSkills.length
      ? ` · 🧩 ${activeSkills.map((s) => `${s.icon} ${s.label}`).join(', ')}`
      : '';
    this._showThinking(
      isLocalRoute
        ? `🖥️ Đang hỏi Local AI ${this._escapeHTML(provName)} (<code>${this._escapeHTML(modelTag)}</code> · chỉ văn bản)...`
        : `📡 <b>Step 1/4</b>: Đang gửi yêu cầu tới ${this._escapeHTML(provName)} (<code>${this._escapeHTML(modelTag)}</code>${this._escapeHTML(skillTag)})...`,
    );

    try {
      let streamUi = this._createStreamUiController(turn);
      turn.attachStreamUi(streamUi);
      let result;
      let fallbackFromLocalReason = turnPlan.routeDecision?.fallbackFrom === 'local'
        ? (turnPlan.routeDecision?.reason || 'routed_to_cloud')
        : null;

      if (isLocalRoute) {
        let localErr = null;
        try {
          const localMessages = this._buildOpenAIMessages(effectivePrompt, [], { historyScope: 'local' });
          const localRes = await callLocalCompanionChat({
            presetId: turnPlan.routeDecision.presetId,
            model: turnPlan.model,
            modelMeta: this._localModelCatalog.get(turnPlan.routeDecision.presetId)?.get(turnPlan.model) || null,
            messages: localMessages,
            signal: turn.signal,
            pageOrigin: typeof window !== 'undefined' ? String(window.location?.origin || '') : '',
            onStreamStart: () => { turnPlan.streamStarted = true; },
            onTextDelta: (delta) => {
              if (!turn.isActive()) return;
              turnPlan.streamStarted = true;
              streamUi.hooks?.onTextDelta?.(delta);
            },
          });
          turn.destroyStreamUi();
          if (!turn.isActive() || !isContextCurrent()) {
            if (turn.isCurrent()) this._hideThinking();
            return buildAbortedReturn();
          }
          // 4.12A hard lock: ALWAYS plain text, ZERO code/tool parsing, ZERO scene mutation even if autoRunCode=true.
          const plainText = stripThinkingTags(String(localRes?.text || ''));
          if (!plainText.trim()) throw Object.assign(new Error('Local AI trả về nội dung rỗng.'), {code:'E_EMPTY_RESPONSE'});
          const kindLabel = localRes?.kind === 'lmstudio' ? 'LM Studio' : 'Ollama';
          const sourceBadge = `🖥️ Local · ${kindLabel} (${localRes.model}) · Chỉ văn bản`;
          this._hideThinking();
          this._addBotMessage(plainText, null, { sourceBadge, sourceKind: 'local' });
          commitCompletedTurn(this.conversationContext, turnsRef, pendingTurn, {
            text: plainText,
            code: null,
            executed: false,
            origin: 'local',
          });
          this._updateContextBadge();
          return {
            ok: true,
            origin: 'local',
            routeMode: turnPlan.routeMode,
            presetId: localRes.presetId,
            model: localRes.model,
            explanation: plainText,
            code: null,
            executed: false,
            executionStatus: 'not_executed',
          };
        } catch (err) {
          turn.destroyStreamUi();
          localErr = err;
        }
        if (!turn.isActive()) {
          if (turn.isCurrent()) this._hideThinking();
          return buildAbortedReturn(localErr);
        }
        if (!isContextCurrent()) {
          this._hideThinking();
          return buildAbortedReturn();
        }
        if (this.isHybridCloudAllowed() && fallbackIdentity === this._fallbackIdentity() && canFallbackLocalToCloud({
          routeDecision: turnPlan.routeDecision,
          turnPlan,
          error: localErr,
          turnActive: turn.isActive(),
        })) {
          fallbackFromLocalReason = localErr?.code || 'local_unavailable';
          const cloudDecision = Object.freeze({
            ...turnPlan.routeDecision,
            backend: 'cloud',
            scope: 'cloud',
            allowCloudFallback: false,
            fallbackFrom: 'local',
            reason: fallbackFromLocalReason,
          });
          turnPlan = this._createTurnExecutionPlan([], null, { routeDecision: cloudDecision });
          turnPlan.turn = turn;
          turnPlan.signal = turn.signal;
          turn.setTurnPlan(turnPlan);
          this._activeTurnPlan = turnPlan;
          streamUi = this._createStreamUiController(turn);
          turn.attachStreamUi(streamUi);
          this._updateThinkingStep(`↪ Local chưa sẵn sàng. Đang chuyển sang Cloud với lịch sử Cloud.`, 30);
        } else {
          throw localErr;
        }
      }
      try {
        // A Hybrid question stays text-only, including when no companion is configured.
        if (fallbackFromLocalReason && turnPlan.routeDecision.taskClass === 'text_qa_explain') {
          turnPlan.execPolicy = resolveCopilotExecutionPolicy(this, { readOnly: true });
          turnPlan.visualCritiqueEnabled = false;
          const messages = buildOpenAIMessageList({
            systemPrompt: this._buildReadOnlyTextPrompt(effectivePrompt),
            committedTurns: turnsRef, historyScope: 'cloud', userPrompt: effectivePrompt,
          });
          const text = await createBridgeStreamTransport(this)(messages, turnPlan.provider, turnPlan,
            { turn, signal: turn.signal, streamHooks: streamUi.hooks });
          if (!turn.isActive() || !isContextCurrent() || !this.isHybridCloudAllowed()) {
            if (turn.isCurrent()) this._hideThinking();
            return buildAbortedReturn();
          }
          const explanation = stripThinkingTags(text);
          if (!explanation.trim()) throw Object.assign(new Error('Cloud trả về nội dung rỗng.'), { code: 'E_EMPTY_RESPONSE' });
          this._hideThinking();
          this._addBotMessage(explanation, null, {
            sourceKind: 'fallback',
            sourceBadge: `↪ Fallback Cloud · ${turnPlan.provider} (${fallbackFromLocalReason})`,
          });
          commitCompletedTurn(this.conversationContext, turnsRef, pendingTurn, { text: explanation, origin: 'cloud' });
          this._updateContextBadge();
          return { ok: true, origin: 'cloud', explanation, code: null, executed: false, executionStatus: 'not_executed' };
        }
        result = await this._callWithFailover(turnPlan.provider, effectivePrompt, currentImages, streamUi.hooks, turnPlan);
      } finally {
        turn.destroyStreamUi();
      }
      if (!turn.isActive()) {
        if (turn.isCurrent()) this._hideThinking();
        return buildAbortedReturn();
      }
      const cloudBadgeOpts = fallbackFromLocalReason
        ? {
            sourceBadge: `↪ Fallback Cloud · ${AI_PROVIDER_CATALOG.providers[turnPlan.provider]?.displayName || turnPlan.provider} (${fallbackFromLocalReason})`,
            sourceKind: 'fallback',
          }
        : null;

      // If user explicitly asked to build/modify/clear 3D objects and LLM answered only prose with 0 code & 0 tool calls, ask once for executable code.
      const asksSceneMutation = /(tạo|thêm|dựng|vẽ|xây|xóa|xoá|dọn|clear|đổi\s*màu|di\s*chuyển|xoay|scale|create|build|add|delete|remove|clear)/i.test(effectivePrompt)
        && !/^(?:trong\s+scene|có\s+những|liệt\s+kê|đọc\s+scene|kiểm\s+tra|what|list|hướng\s+dẫn|tại\s+sao|là\s+gì)/i.test(effectivePrompt.trim());
      if (result && !result.code && !(result._toolCallsCount > 0) && asksSceneMutation && currentImages.length === 0 && isContextCurrent()) {
        this._updateThinkingStep(`🔁 Yêu cầu dựng/sửa 3D chưa có khối mã thực thi — đang yêu cầu AI trả về code chuẩn \`studio\`...`, 48);
        const fixPrompt =
          `Yêu cầu người dùng: "${effectivePrompt}"\n` +
          `Bạn vừa trả lời bằng chữ nhưng CHƯA có mã JavaScript hoặc JSON tool call nên màn hình chưa thay đổi.\n` +
          `Hãy trả về DUY NHẤT 1 khối \`\`\`javascript ... \`\`\` dùng API \`studio\` (ví dụ \`studio.addCube(...)\`, \`studio.clearScene()\`, \`window.scene.getObjectByName(...)\`). KHÔNG giải thích suông.`;
        const retryRes = await this._callWithFailover(turnPlan.provider, fixPrompt, [], null, turnPlan);
        if (!turn.isActive()) {
          if (turn.isCurrent()) this._hideThinking();
          return buildAbortedReturn();
        }
        if (retryRes && (retryRes.code || retryRes._toolCallsCount > 0)) {
          result = retryRes;
        }
      }

      this._updateThinkingStep(`🧠 <b>Step 2/4</b>: Đã nhận phản hồi! Đang trích xuất mã Three.js DSL...`, 65);

      if (result && result.code) {
        if (!isContextCurrent()) {
          if (turn.isCurrent()) this._hideThinking();
          return buildAbortedReturn();
        }
        this._updateThinkingStep(`⚡ <b>Step 3/4</b>: Đang biên dịch & dựng hình 3D trong Viewport...`, 85);

        let finalCode = result.code;
        let autoDslComparison = null;
        let finalExplanation = result.explanation || 'Đã tạo kịch bản dựng hình 3D:';
        let executed = false;
        let executionStatus = 'not_executed';
        let executionError = null;

        const allowCodeExecution = turnPlan?.execPolicy
          ? turnPlan.execPolicy.allowCodeExecution
          : Boolean(this.settings.autoRunCode);
        if (allowCodeExecution) {
          const ran = await this.executeGeneratedCode(finalCode, { turn });
          if (!turn.isActive()) {
            if (turn.isCurrent()) this._hideThinking();
            return buildAbortedReturn();
          }
          if (ran) {
            executed = true;
            executionStatus = 'executed';
          } else if (this._lastExecutionError?.blocked) {
            this._hideThinking();
            this._updateContextBadge();
            return {
              ok: false,
              blocked: true,
              error: this._lastExecutionError.message || 'Code blocked by security guard',
              executed: false,
              executionStatus: 'blocked',
              explanation: null,
              code: null,
            };
          } else if (this._lastExecutionError) {
            // Tự sửa lỗi runtime 1 lượt nếu code không vi phạm bảo mật nhưng gặp lỗi JS/API
            this._updateThinkingStep(`🔧 <b>Auto-Repair</b>: Phát hiện lỗi (${this._escapeHTML(this._lastExecutionError.message)}). Đang nhờ AI tự sửa...`, 78);
            try {
              const errDetail = this._lastExecutionError.stack || this._lastExecutionError.message || 'Unknown error';
              const repairPrompt =
                `Đoạn mã JavaScript trước đó bị lỗi runtime.\n` +
                `Lỗi: "${errDetail}"\n` +
                `Đoạn mã gây lỗi:\n\`\`\`javascript\n${String(finalCode || '').slice(0, 6000)}\n\`\`\`\n` +
                `Yêu cầu gốc: "${effectivePrompt}"\nHãy sửa lỗi cụ thể dựa trên lỗi/code trên và trả về DUY NHẤT 1 khối \`\`\`javascript ... \`\`\` chạy hoàn chỉnh.`;
              const repaired = await this._callWithFailover(turnPlan.provider, repairPrompt, [], null, turnPlan);
              if (!turn.isActive()) {
                if (turn.isCurrent()) this._hideThinking();
                return buildAbortedReturn();
              }
              if (repaired && repaired.code) {
                const retryOk = await this.executeGeneratedCode(repaired.code, { turn });
                if (!turn.isActive()) {
                  if (turn.isCurrent()) this._hideThinking();
                  return buildAbortedReturn();
                }
                if (retryOk) {
                  executed = true;
                  executionStatus = 'repaired';
                  finalCode = repaired.code;
                  finalExplanation = (repaired.explanation || finalExplanation) + '\n\n*(✓ Đã tự động phát hiện và sửa lỗi thực thi cho bạn.)*';
                } else if (this._lastExecutionError?.blocked) {
                  this._hideThinking();
                  this._updateContextBadge();
                  return {
                    ok: false,
                    blocked: true,
                    error: this._lastExecutionError.message || 'Repaired code blocked by security guard',
                    executed: false,
                    executionStatus: 'blocked',
                    explanation: null,
                    code: null,
                  };
                } else {
                  executionStatus = 'failed';
                  executionError = this._lastExecutionError?.message || 'Repaired code execution failed';
                }
              } else {
                executionStatus = 'failed';
                executionError = this._lastExecutionError?.message || 'Auto-repair produced no executable code';
              }
            } catch (repairErr) {
              if (!turn.isActive()) {
                if (turn.isCurrent()) this._hideThinking();
                return buildAbortedReturn(repairErr);
              }
              executionStatus = 'failed';
              executionError = repairErr?.message || this._lastExecutionError?.message || 'Auto-repair failed';
            }
          } else {
            executionStatus = 'failed';
            executionError = 'Code execution failed';
          }

          // Auto-fit 4K shadow frustum for hero builds so architectural/medium scenes never suffer clipped shadows
          if (executed && turn.isActive() && isContextCurrent() && typeof window !== 'undefined') {
            this._lastHeroPrompt = effectivePrompt;
            this._lastHeroImages = currentImages;
            this._lastHeroSceneEpoch = window.sceneManager?._sceneEpoch ?? 0;
            try {
              const diagSnap = this._computeSceneDiagnostics();
              if (diagSnap && diagSnap.diag > 6 && typeof window.engine?.fitShadowFrustumToScene === 'function') {
                window.engine.fitShadowFrustumToScene();
              }
            } catch (_) {}

            // 2-Pass Vision Self-Critique: AI captures its own rendered 3D viewport, diagnoses flaws, and upgrades craftsmanship
            if (this._shouldRunAutoVisualCritique(effectivePrompt, finalCode, currentImages)) {
              this._updateThinkingStep(`🔍 <b>Vision QA (Pass 2/2)</b>: Đang chụp ảnh 3D vừa dựng để AI tự soi tỷ lệ, lỗi khối & nâng cấp chi tiết...`, 88);
              try {
                const refined = await this.refineCurrentSceneWithVision({
                  originalPrompt: effectivePrompt,
                  referenceImages: currentImages,
                  previousCode: finalCode,
                  turnPlan,
                  turn,
                  source: 'auto',
                });
                if (!turn.isActive()) {
                  if (turn.isCurrent()) this._hideThinking();
                  return buildAbortedReturn();
                }
                if (refined?._comparison) autoDslComparison = refined._comparison;
                if (refined?.ok && refined.code) {
                  finalCode = refined.code;
                  const metaLine = refined.metrics
                    ? ` *(🔍 Vision QA Pass 2: ${refined.metrics.width}×${refined.metrics.height}×${refined.metrics.depth}m · ${refined.metrics.renderedTris.toLocaleString()} tris · ${refined.metrics.drawCalls} draw calls)*`
                    : ' *(🔍 Đã tự soi ảnh 3D & nâng cấp chi tiết ở Pass 2)*';
                  finalExplanation = (refined.explanation || finalExplanation) + `\n\n${metaLine}`;
                }
              } catch (visErr) {
                if (!turn.isActive()) {
                  if (turn.isCurrent()) this._hideThinking();
                  return buildAbortedReturn(visErr);
                }
                console.warn('[AICopilot Vision QA] Pass 2 skipped cleanly; keeping Pass 1 result:', visErr?.message || visErr);
              }
            }
          }
        }

        if (result._usedModel && result._usedModel !== modelTag) {
          finalExplanation += `\n\n*(⚡ Lưu ý: model \`${modelTag}\` tạm bận nên hệ thống đã tự chuyển dự phòng sang \`${result._usedModel}\`.)*`;
        }

        if (!turn.isActive()) {
          if (turn.isCurrent()) this._hideThinking();
          return buildAbortedReturn();
        }

        const step4Msg = executed
          ? '🎨 <b>Step 4/4</b>: Hoàn tất lưới, vật liệu PBR & đồng bộ Outliner!'
          : (executionStatus === 'not_executed'
            ? '📝 <b>Step 4/4</b>: Đã tạo mã 3D (chưa tự động thực thi).'
            : '⚠️ <b>Step 4/4</b>: Mã 3D chưa thực thi được trong Viewport.');
        this._updateThinkingStep(step4Msg, 100);
        await new Promise(r => setTimeout(r, 350));

        if (!turn.isActive()) {
          if (turn.isCurrent()) this._hideThinking();
          return buildAbortedReturn();
        }
        this._hideThinking();

        this._addBotMessage(finalExplanation, finalCode, {
          ...(autoDslComparison ? { comparison: autoDslComparison } : {}),
          ...(cloudBadgeOpts || {}),
        });

        if (executionStatus === 'not_executed' || executionStatus === 'executed' || executionStatus === 'repaired') {
          commitCompletedTurn(this.conversationContext, turnsRef, pendingTurn, {
            text: finalExplanation || '',
            code: finalCode,
            executed,
          });
        }
        this._updateContextBadge();
        return {
          ok: true,
          explanation: finalExplanation,
          code: finalCode,
          executed,
          executionStatus,
          ...(executionError ? { executionError } : {}),
        };
      }

      if (result && result.explanation) {
        if (!turn.isActive()) {
          if (turn.isCurrent()) this._hideThinking();
          return buildAbortedReturn();
        }
        let observationSummary = null;
        let selfCorrection = null;
        let structuredComparison = null;
        if (Array.isArray(result.committedTxIds) && result.committedTxIds.length > 0 && isContextCurrent()) {
          if (!turnPlan?.execPolicy?.readOnly && this.settings.autoRunCode !== false) {
            try {
              const scopedTargetIds = result.correctionTargetIds || [];
              selfCorrection = await this._runPostTurnSelfCorrection({
                promptText: effectivePrompt,
                scopedTargetIds,
                turnPlan,
                turn,
                onComparisonReady: (cmp) => { structuredComparison = cmp; },
              });
              if (selfCorrection?.status === 'IMPROVED_ACCEPTED' && selfCorrection.committedTxId) {
                result.committedTxIds = [...result.committedTxIds, selfCorrection.committedTxId];
                if (result.turnTrace) {
                  const smDepth = typeof window !== 'undefined' && Array.isArray(window.sceneManager?.undoStack)
                    ? window.sceneManager.undoStack.length
                    : result.turnTrace.undoDepthAfter;
                  result.turnTrace = {
                    ...result.turnTrace,
                    committedTxIds: [...(result.turnTrace.committedTxIds || []), selfCorrection.committedTxId],
                    undoSteps: (result.turnTrace.committedTxIds?.length || 0) + 1,
                    undoDepthAfter: smDepth,
                    canUndo: true,
                  };
                }
              }
            } catch (_) {
              selfCorrection = null;
            }
            if (!turn.isActive() || !isContextCurrent()) {
              if (turn.isCurrent()) this._hideThinking();
              return buildAbortedReturn();
            }
          }
          try {
            const postObs = await this.observeCurrentScene({
              includeVisual: false,
              turn,
              signal: turn.signal,
            });
            if (postObs?.ok && !postObs.aborted && turn.isActive() && isContextCurrent()) {
              observationSummary = {
                scorecard: postObs.scorecard,
                scorecardText: postObs.scorecardText,
              };
            }
          } catch (_) {
            observationSummary = null;
          }
          if (!turn.isActive() || !isContextCurrent()) {
            if (turn.isCurrent()) this._hideThinking();
            return buildAbortedReturn();
          }
        }
        this._hideThinking();
        this._lastAgentTurnTrace = result.turnTrace || null;
        this._addBotMessage(result.explanation, null, {
          ...(structuredComparison ? { comparison: structuredComparison } : {}),
          ...(cloudBadgeOpts || {}),
        });
        commitCompletedTurn(this.conversationContext, turnsRef, pendingTurn, {
          text: result.explanation,
          code: null,
        });
        this._updateContextBadge();
        return {
          ok: true,
          explanation: result.explanation,
          code: null,
          executed: false,
          executionStatus: 'not_executed',
          toolCommitId: result.toolCommitId,
          ...(Array.isArray(result.committedTxIds) && result.committedTxIds.length ? { committedTxIds: result.committedTxIds } : {}),
          ...(result.turnTrace ? { turnTrace: result.turnTrace } : {}),
          ...(observationSummary ? { observationSummary } : {}),
          ...(selfCorrection ? { selfCorrection } : {}),
        };
      }

      if (!turn.isActive()) {
        if (turn.isCurrent()) this._hideThinking();
        return buildAbortedReturn();
      }
      this._hideThinking();
      const emptyMsg = 'AI chưa tạo được mã cho yêu cầu này. Hãy thử mô tả chi tiết hơn.';
      this._addBotMessage(emptyMsg);
      this._updateContextBadge();
      return { ok: false, error: emptyMsg, explanation: emptyMsg, code: null, executed: false, executionStatus: 'not_executed' };
    } catch (err) {
      if (!turn.isActive()) {
        if (turn.isCurrent()) this._hideThinking();
        return buildAbortedReturn(err);
      }
      // Local fallbacks are strictly forbidden for BYOK turns, post-tool/post-stream failures,
      // uncertain transport/network/timeout failures, or auth/validation/quota/policy errors.
      const allowLocalFallback = !this.isLocalOnlyMode()
        && !isLocalRoute
        && turnPlan?.routeMode !== AI_ROUTING_MODES.HYBRID_AUTO
        && turnPlan?.authMode === 'managed'
        && !turnPlan?.toolDispatched
        && !turnPlan?.streamStarted
        && !['validation', 'auth', 'upstream_redirect', 'upstream_uncertain', 'upstream_stream_error', 'provider_quota', 'aborted', 'tool_loop_limit'].includes(err?.category)
        && !String(err?.code || '').startsWith('E_BYOK')
        && err?.code !== 'E_AUTH_SESSION_CHANGED'
        && err?.code !== 'E_UNTRUSTED_DESTINATION'
        && err?.code !== 'E_CAPABILITY_UNSUPPORTED'
        && err?.code !== 'E_INVALID_MODEL'
        && err?.code !== 'E_INVALID_PROVIDER'
        && err?.code !== 'E_PROVIDER_UNSUPPORTED'
        && err?.code !== 'E_UPSTREAM_UNCERTAIN'
        && err?.code !== 'E_NETWORK'
        && err?.code !== 'E_TIMEOUT';

      // Fallback: Nếu là yêu cầu dựng hình 3D (chỉ ở managed mode) -> chạy bộ dựng hình Procedural nội bộ
      const localPlan = allowLocalFallback ? this._buildLocalProceduralFallback(effectivePrompt) : null;
      if (localPlan && localPlan.code) {
        const allowLocalCodeExecution = turnPlan?.execPolicy
          ? turnPlan.execPolicy.allowCodeExecution
          : Boolean(this.settings.autoRunCode);
        if (!allowLocalCodeExecution) {
          this._hideThinking();
          this._addBotMessage(
            `⚡ Cloud AI tạm gián đoạn (${err.message || 'máy chủ bận'}), Copilot đã đề xuất mã **dựng 3D nội bộ** (chưa tự động thực thi):\n\n${localPlan.explanation}`,
            localPlan.code,
            { sourceBadge: '🧩 Offline Template (mẫu cục bộ, không phải LLM)', sourceKind: 'fallback' },
          );
          this._updateContextBadge();
          return {
            ok: true,
            fallback: 'local-3d',
            explanation: localPlan.explanation,
            code: localPlan.code,
            executed: false,
            executionStatus: 'not_executed',
          };
        }

        const ranLocal = await this.executeGeneratedCode(localPlan.code, { turn });
        if (!turn.isActive()) {
          if (turn.isCurrent()) this._hideThinking();
          return buildAbortedReturn();
        }
        this._hideThinking();
        if (ranLocal) {
          this._addBotMessage(
            `⚡ Cloud AI tạm gián đoạn (${err.message || 'máy chủ bận'}), Copilot đã dùng **bộ dựng 3D nội bộ** cho bạn:\n\n${localPlan.explanation}`,
            localPlan.code,
            { sourceBadge: '🧩 Offline Template (mẫu cục bộ, không phải LLM)', sourceKind: 'fallback' },
          );
          commitCompletedTurn(this.conversationContext, turnsRef, pendingTurn, {
            text: localPlan.explanation,
            code: localPlan.code,
            executed: true,
          });
          this._updateContextBadge();
          return {
            ok: true,
            fallback: 'local-3d',
            explanation: localPlan.explanation,
            code: localPlan.code,
            executed: true,
            executionStatus: 'executed',
          };
        }
      }

      // Restore draft & attachments if a pre-network validation error occurred after clearing (e.g., bridged tool protocol pushed JSON > 2 MiB)
      const isPreNetworkValidationErr = !turnPlan?.streamStarted
        && !turnPlan?.toolDispatched
        && ['E_PAYLOAD_TOO_LARGE', 'E_INVALID_IMAGE_URL', 'E_INVALID_IMAGE_SIGNATURE', 'E_IMAGE_TOO_LARGE', 'E_TOO_MANY_IMAGES', 'E_CAPABILITY_UNSUPPORTED'].includes(err?.code);
      let draftPreserved = false;
      if (isPreNetworkValidationErr && isContextCurrent()) {
        if (this.textarea && !this.textarea.value) this.textarea.value = rawPrompt;
        if (currentImages.length > 0 && this.attachedImages.length === 0) {
          if (draftSnapshot && draftSnapshot.length > 0 && this._intake?.restoreDraft) {
            this._intake.restoreDraft(draftSnapshot);
          } else {
            this._intake?.setItems?.(currentImages);
          }
        }
        try { userMsgEl?.remove?.(); } catch (_) {}
        draftPreserved = true;
      }

      this._hideThinking();
      const safeErrMsg = redactSecrets(err?.message || 'Lỗi kết nối máy chủ AI');
      console.error('[AICopilot Error]', safeErrMsg);
      this._addBotMessage(
        `❌ **Không thể tạo phản hồi AI**:\n\n> \`${safeErrMsg}\`\n\n` +
        (turnPlan?.routeScope === 'local' ? 'Kiểm tra kết nối và model trong cài đặt Local AI.' :
        `💡 Hãy thử lại sau vài giây hoặc mở **⚙️ Cài đặt** để chuyển sang model nhanh/ổn định như **gemini-3.5-flash-lite** hoặc **gpt-4o-mini**.`)
      );
      return {
        ok: false,
        error: redactSecrets(this._lastExecutionError?.message || safeErrMsg || 'AI request failed'),
        ...(err?.code ? { errorCode: err.code } : {}),
        ...(draftPreserved ? { draftPreserved: true } : {}),
        explanation: null,
        code: null,
        executed: false,
        executionStatus: this._lastExecutionError?.blocked ? 'blocked' : 'failed',
      };
    } finally {
      turn.destroyStreamUi();
      if (this._turnController.finishTurn(turn)) {
        this._activeTurnPlan = null;
        this._activeAbortController = null;
        this.isGenerating = false;
        this.sendBtn.disabled = false;
        if (this.stopBtn) this.stopBtn.hidden = true;
        this.textarea.focus();
      }
      if (!this.isGenerating) this._activeTurnHasImages = false;
      draftSnapshot = null;
    }
  }

  _setVisionQa(enabled) {
    this.settings.visualCritique = enabled;
    if (enabled) return;
    this._visionEpoch = (this._visionEpoch || 0) + 1;
    this._cancelActiveObservations();
    this._cancelActiveSelfCorrection();
    if (this._activeTurnHasImages && this.isGenerating) this.stopGeneration();
  }

  _shouldRunAutoVisualCritique(promptText = '', code = '', images = []) {
    if (this.settings.visualCritique === false) return false;
    if (typeof window === 'undefined' || !window.engine?.renderer?.domElement) return false;
    if (resolveCopilotExecutionPolicy(this).readOnly) return false;
    const activeProvider = normalizeClientProvider(this.settings.provider, this.serverCapabilities);
    const activeModel = this._modelForProvider(activeProvider);
    if (!modelSupportsVision(activeProvider, activeModel, this._serverCustomModels)) return false;
    if (!code || /studio\.tutor\.(?:guideSteps|command)/i.test(code)) return false;
    const stripped = String(code).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '').trim();
    if (/^studio\.clearScene\s*\(\s*\)\s*;?$/i.test(stripped)) return false;
    if (Array.isArray(images) && images.length > 0) return true;
    const norm = String(promptText || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/gi, 'd')
      .toLowerCase();
    // Skip minor incremental edits (recolor/move/rotate/scale/delete/clear/single primitive)
    if (/\b(clear|xoa|don|xoay|rotate|di chuyen|move|doi mau|recolor|scale|phong to|thu nho|add a cube|add cube|them khoi lap phuong|them hinh cau)\b/.test(norm) && !/\b(build|create|design|dung|xay|thiet ke)\b/.test(norm)) {
      return false;
    }
    return /\b(house|villa|castle|church|cathedral|temple|pagoda|palace|tower|bridge|building|skyscraper|city|village|monument|stadium|museum|interior|living\s*room|bedroom|kitchen|car|supercar|truck|train|plane|aircraft|ship|spaceship|starship|boat|yacht|robot|mech|gundam|drone|windmill|portal|pool|furniture|sofa|chair|table|lamp|valve|engine|machine|sword|weapon|shield|character|creature|dragon|nha|biet thu|lau dai|nha tho|den tho|chua|cung dien|thap|cau|toa nha|thanh pho|noi that|phong khach|sieu xe|o to|xe hoi|tau|phi thuyen|may bay|ro bot|coi xay gio|ho boi|ban ghe|co khi|kiem|vu khi)\b/.test(norm);
  }

  _computeSceneDiagnostics() {
    if (typeof window === 'undefined') return null;
    const THREE = window.THREE || this.studio?.THREE;
    const sm = window.sceneManager;
    const root = sm?.rootContainer || window.engine?.scene;
    if (!THREE || !root) return null;
    const box = new THREE.Box3();
    let meshCount = 0;
    root.updateMatrixWorld(true);
    root.traverse((obj) => {
      if (!obj.visible || obj.userData?.isSystemObject || obj.userData?.isHelper || obj.userData?.isGizmo) return;
      if (obj.isMesh || obj.isInstancedMesh) {
        // Ignore oversized flat ground/horizon planes when computing hero bounds
        const b = new THREE.Box3().setFromObject(obj);
        if (!b.isEmpty()) {
          const sz = b.getSize(new THREE.Vector3());
          if (!(sz.y < 0.25 && Math.max(sz.x, sz.z) > 80)) {
            box.union(b);
          }
          meshCount++;
        }
      }
    });
    if (box.isEmpty()) return null;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const diag = Math.max(0.5, size.length());
    const budget = typeof this.studio?.inspectSceneBudget === 'function'
      ? this.studio.inspectSceneBudget(root, { tier: diag > 12 ? 'architecture' : 'product' })
      : null;
    return {
      meshCount,
      width: Number(size.x.toFixed(2)),
      height: Number(size.y.toFixed(2)),
      depth: Number(size.z.toFixed(2)),
      minY: Number(box.min.y.toFixed(3)),
      maxY: Number(box.max.y.toFixed(3)),
      center: [center.x, center.y, center.z],
      diag: Number(diag.toFixed(2)),
      renderedTris: budget?.renderedTris || 0,
      drawCalls: budget?.drawCalls || meshCount,
      uniqueMaterials: budget?.uniqueMaterials || 0,
      uniqueImages: budget?.uniqueImages || 0,
    };
  }

  /**
   * Post-turn bounded self-correction for Structured Agent turns (Track 4.10B).
   * Enforces 1 round / 1 request, position-only object.transform on scoped exact targets,
   * Geometry-only fallback for non-vision models (0 image_url), and cancellation on Stop/Clear/BYOK.
   */
  async _runPostTurnSelfCorrection({
    promptText = '',
    scopedTargetIds = [],
    turnPlan = null,
    turn = null,
    onComparisonReady = null,
  } = {}) {
    const win = typeof window !== 'undefined' ? window : null;
    const sm = win?.sceneManager || null;
    const eng = win?.engine || this.studio?.engine || null;
    const root = sm?.rootContainer || sm?.scene || eng?.scene || null;
    const agent = win?.agent || null;
    const commandRegistry = win?.commandRegistry || this.__agentToolBridge?.commandRegistry || null;
    if (!root || !agent?._tx) return { ok: false, status: 'SKIPPED_UNAVAILABLE', committedTxId: null };

    const admitted = turnPlan || this._activeTurnPlan || null;
    if (this.isLocalOnlyMode() || admitted?.routeMode === 'local_only' || admitted?.routeScope === 'local') {
      return { ok: false, status: 'SKIPPED_LOCAL_ONLY', committedTxId: null };
    }
    const policy = admitted?.execPolicy || resolveCopilotExecutionPolicy(this);
    if (policy?.readOnly || this.settings.autoRunCode === false) {
      return { ok: false, status: 'SKIPPED_READ_ONLY', committedTxId: null };
    }
    if (!this._activeSelfCorrectionControllers) this._activeSelfCorrectionControllers = new Set();

    const startConvEpoch = this._conversationEpoch || 0;
    const startCorrEpoch = this._selfCorrectionEpoch || 0;
    const startVisionEpoch = this._visionEpoch || 0;
    const startByokEpoch = this._byokEpoch || 0;
    const startSceneEpoch = sm?._sceneEpoch ?? 0;
    const corrAc = new AbortController();
    const parentSignal = turn?.signal || admitted?.signal || null;
    const onParentAbort = () => {
      try { corrAc.abort(parentSignal?.reason || Object.assign(new Error('Self-correction cancelled.'), { code: 'E_CANCELLED' })); } catch (_) {}
    };
    if (parentSignal?.aborted) onParentAbort();
    else parentSignal?.addEventListener?.('abort', onParentAbort, { once: true });
    this._activeSelfCorrectionControllers.add(corrAc);

    const provider = normalizeClientProvider(admitted?.provider || this.settings.provider, this.serverCapabilities);
    const model = admitted?.model || this._modelForProvider(provider);
    const canVisual = Boolean(
      this.settings.visualCritique !== false
      && admitted?.visualCritiqueEnabled !== false
      && modelSupportsVision(provider, model, this._serverCustomModels)
      && eng?.renderer?.domElement
    );

    const isCancelledFn = () => Boolean(
      this._disposed
      || corrAc.signal.aborted
      || (this._conversationEpoch || 0) !== startConvEpoch
      || (this._selfCorrectionEpoch || 0) !== startCorrEpoch
      || (sm?._sceneEpoch ?? 0) !== startSceneEpoch
      || (turn && !turn.isActive())
      || (admitted?.authMode === 'byok' && ((this._byokEpoch || 0) !== startByokEpoch || !admitted.credentialRef?.readKey?.()))
      || (canVisual && (this.settings.visualCritique === false || (this._visionEpoch || 0) !== startVisionEpoch))
    );

    try {
      if (isCancelledFn()) return { ok: false, status: 'ABORTED_STOP_OR_CLEAR', committedTxId: null };
      const defs = this.__agentToolBridge?.catalog?.defs || new Map();
      const executor = this.__agentToolBridge?.orchestrator?.executor
        || (commandRegistry ? createRegistryToolExecutor({ commandRegistry, agent, defs }) : null);
      if (!executor) return { ok: false, status: 'SKIPPED_UNAVAILABLE', committedTxId: null };

      const undoDepthBefore = Array.isArray(sm?.undoStack) ? sm.undoStack.length : null;
      const domEl = eng?.renderer?.domElement || null;
      const viewport = domEl && (domEl.clientWidth || domEl.width)
        ? { width: domEl.clientWidth || domEl.width, height: domEl.clientHeight || domEl.height }
        : null;

      let beforeVisual = null;
      const proposeFn = async ({ baselineScorecard, allowedTargetIds, signal }) => {
        const corrImages = [];
        if (canVisual) {
          const obs = await this.observeCurrentScene({ includeVisual: true, preset: 'overview_2x2', turn, signal });
          if (signal.aborted || obs?.aborted || isCancelledFn()) throw Object.assign(new Error('Self-correction cancelled.'), { code: 'E_CANCELLED' });
          if (obs?.ok && obs.visual?.dataUrl && obs.renderSanity?.allPanelsValid) {
            beforeVisual = {
              dataUrl: obs.visual.dataUrl,
              framingSpec: obs.framingSpec || null,
              width: obs.visual.width || 1024,
              height: obs.visual.height || 1024,
            };
            corrImages.push({ id: 'self_corr_qa', name: 'self_correction_2x2.jpg', type: 'image/jpeg', dataUrl: obs.visual.dataUrl });
          }
        }
        const corrPrompt =
          '[BOUNDED SELF-CORRECTION 4.10B — JSON PROPOSAL ONLY]\n'
          + `User brief: "${promptText}"\n`
          + `${formatScorecardForPrompt(baselineScorecard)}\n`
          + `Allowed target IDs (ONLY these may be moved): ${JSON.stringify(allowedTargetIds)}\n`
          + 'You may ONLY propose position-only `object.transform` adjustments on the allowed target IDs to fix exact floating/sunk/interpenetrating/framing defects. Do NOT emit scale, rotation, visible, delete, or any other tool.\n'
          + 'Return STRICT JSON only: {"action":"propose_corrections","rationale":"...","corrections":[{"tool":"object.transform","args":["<id>",{"position":[x,y,z]}]}]} OR {"action":"no_change","rationale":"..."}.';
        const sourcePlan = admitted || this._createTurnExecutionPlan(corrImages, provider);
        const corrPlan = {
          ...sourcePlan,
          provider,
          model,
          turn,
          signal,
          execPolicy: resolveCopilotExecutionPolicy(this, { readOnly: true }),
          allowAutoFailover: false, proposalOnly: 'position',
        };
        const resp = await this._callWithFailover(provider, corrPrompt, corrImages, null, corrPlan);
        return resp?.explanation || resp?.code || '';
      };

      const res = await runBoundedSelfCorrection({
        root,
        camera: eng?.camera || null,
        sceneManager: sm,
        engine: eng,
        agent,
        commandRegistry,
        executor,
        defs,
        scopedTargetIds,
        promptText,
        includeVisual: canVisual,
        signal: corrAc.signal,
        propose: proposeFn,
        isCancelledFn,
        viewport,
      });

      if (res?.status === 'IMPROVED_ACCEPTED' && res.committedTxId) {
        const undoDepthAfter = Array.isArray(sm?.undoStack) ? sm.undoStack.length : null;
        this._lastSelfCorrectionTrace = {
          canUndo: true,
          committedTxIds: [res.committedTxId],
          undoDepthBefore,
          undoDepthAfter,
          undoSteps: 1,
        };
      }
      if (typeof onComparisonReady === 'function' && shouldRenderComparisonCard(res?.status)) {
        let afterVisualUrl = null;
        let visualUnavailableReason = '';
        if (res.status === 'IMPROVED_ACCEPTED' && canVisual && beforeVisual?.dataUrl && !isCancelledFn()) {
          try {
            const afterObs = await this.observeCurrentScene({
              includeVisual: true,
              preset: 'overview_2x2',
              framing: beforeVisual.framingSpec,
              turn,
              signal: corrAc.signal,
            });
            const topAfter = Array.isArray(sm?.undoStack) && sm.undoStack.length > 0 ? sm.undoStack[sm.undoStack.length - 1] : null;
            const stillOwned = !isCancelledFn()
              && (sm?._sceneEpoch ?? 0) === startSceneEpoch
              && topAfter?.isAgentCommand === true
              && String(topAfter?.txId || '') === String(res.committedTxId);
            if (stillOwned && afterObs?.ok && !afterObs.aborted && afterObs.visual?.dataUrl && afterObs.renderSanity?.allPanelsValid) {
              afterVisualUrl = afterObs.visual.dataUrl;
            } else {
              visualUnavailableReason = 'Không thể chụp ảnh Sau đồng khung; kết quả tự sửa & hoàn tác vẫn hợp lệ.';
            }
          } catch (_) {
            visualUnavailableReason = 'Không thể chụp ảnh Sau đồng khung; kết quả tự sửa & hoàn tác vẫn hợp lệ.';
          }
        }
        onComparisonReady({
          kind: 'structured',
          status: res.status,
          committedTxId: res.committedTxId || null,
          canRevert: Boolean(res.status === 'IMPROVED_ACCEPTED' && res.committedTxId),
          sceneEpoch: startSceneEpoch,
          includeVisual: canVisual,
          appliedCount: res.appliedCount || 0,
          rationale: res.rationale || '',
          reason: res.reason || res.error || '',
          baselineScorecard: res.baselineScorecard || null,
          finalScorecard: res.status === 'IMPROVED_ACCEPTED' ? (res.finalScorecard || null) : null,
          visualUnavailableReason,
          _beforeDataUrl: afterVisualUrl ? beforeVisual?.dataUrl : null,
          _afterDataUrl: afterVisualUrl,
          _previewWidth: beforeVisual?.width || 1024,
          _previewHeight: beforeVisual?.height || 1024,
        });
      }
      return res;
    } finally {
      this._activeSelfCorrectionControllers?.delete(corrAc);
      parentSignal?.removeEventListener?.('abort', onParentAbort);
    }
  }

  async _captureDiagnosticSnapshot(options) {
    const obs = await this.observeCurrentScene({ ...options, includeVisual: true, preset: 'overview_2x2' });
    if (obs.aborted) return obs;
    if (!obs.ok || !obs.visual?.dataUrl || !obs.renderSanity?.allPanelsValid) return null;
    const metrics = this._computeSceneDiagnostics();
    return metrics
      ? {
          dataUrl: obs.visual.dataUrl,
          metrics,
          scorecardText: obs.scorecardText,
          scorecard: obs.scorecard,
          framingSpec: obs.framingSpec || null,
          width: obs.visual.width || 1024,
          height: obs.visual.height || 1024,
        }
      : null;
  }

  /**
   * Read-only multi-view & deterministic Scorecard observation (Track 4.10A).
   * Cancellable by Clear/Stop even for Geometry-only runs (_activeTurnHasImages === false).
   * Never mutates scene, userData.agentId, selection, or Undo history; never caches base64.
   */
  async observeCurrentScene({
    includeVisual = true,
    referenceImages = [],
    preset = 'overview_2x2',
    framing = null,
    signal = null,
    turn = null,
  } = {}) {
    const sceneCurrent = bindSceneRevision();
    const startObsEpoch = this._observationEpoch || 0;
    const startConvEpoch = this._conversationEpoch || 0;
    const obsAc = new AbortController();
    const parentSignal = signal || turn?.signal || null;
    const onParentAbort = () => {
      try { obsAc.abort(parentSignal?.reason || Object.assign(new Error('Observation cancelled.'), { code: 'E_CANCELLED' })); } catch (_) {}
    };
    if (parentSignal?.aborted) onParentAbort();
    else parentSignal?.addEventListener?.('abort', onParentAbort, { once: true });
    this._activeObservationControllers?.add(obsAc);

    const isCancelled = () => Boolean(
      this._disposed
      || !sceneCurrent()
      || obsAc.signal.aborted
      || (this._observationEpoch || 0) !== startObsEpoch
      || (this._conversationEpoch || 0) !== startConvEpoch
      || (turn && !turn.isActive())
    );
    const assertActive = () => {
      if (isCancelled()) {
        throw Object.assign(new Error('Observation cancelled.'), { code: 'E_CANCELLED' });
      }
    };

    try {
      if (isCancelled()) return { ok: false, aborted: true, code: 'E_CANCELLED' };

      const win = typeof window !== 'undefined' ? window : null;
      const sm = win?.sceneManager || null;
      const eng = win?.engine || this.studio?.engine || null;
      const root = sm?.rootContainer || sm?.scene || eng?.scene || null;
      if (!root) return { ok: false, aborted: false, code: 'E_UNAVAILABLE', reason: 'Scene unavailable' };

      let visual = null;
      if (includeVisual && eng?.renderer?.domElement && eng?.camera) {
        const refImg = Array.isArray(referenceImages) ? referenceImages.find((img) => img?.dataUrl && mapReferenceRoleToView(img.role).eligible) || null : null;
        const cap = await captureMultiViewObservation({
          engine: eng,
          sceneManager: sm,
          app: win?.app || { engine: eng },
          preset,
          framing,
          referenceImage: refImg,
          signal: obsAc.signal,
        });
        if (cap?.aborted || isCancelled()) return { ok: false, aborted: true, code: 'E_CANCELLED' };
        if (cap?.ok) visual = cap;
      }

      const domEl = eng?.renderer?.domElement || null;
      const viewport = domEl && (domEl.clientWidth || domEl.width)
        ? { width: domEl.clientWidth || domEl.width, height: domEl.clientHeight || domEl.height }
        : null;
      const idRegistry = win?.agent?._identityLookup || null;
      const scorecard = await computeSceneQualityScorecard(root, {
        camera: eng?.camera || null,
        viewport,
        renderer: eng?.renderer || null,
        idRegistry,
        signal: obsAc.signal,
        assertActive,
        renderSanity: visual?.renderSanity || null,
        comparison: visual?.comparison || null,
      });
      if (isCancelled()) return { ok: false, aborted: true, code: 'E_CANCELLED' };

      const scorecardText = formatScorecardForPrompt(scorecard);
      // Store ONLY base64-free summary metadata (zero dataUrl persisted in instance state)
      this._lastObservationSummary = {
        scorecard,
        scorecardText,
        renderSanity: visual?.renderSanity || null,
        framingSpec: visual?.framingSpec || null,
        observedAt: Date.now(),
      };
      return {
        ok: true,
        aborted: false,
        scorecard,
        scorecardText,
        visual,
        renderSanity: visual?.renderSanity || null,
        framingSpec: visual?.framingSpec || null,
        comparison: visual?.comparison || null,
      };
    } catch (err) {
      if (isCancelled() || err?.code === 'E_CANCELLED' || err?.code === 'E_TIMEOUT') {
        return { ok: false, aborted: true, code: err?.code || 'E_CANCELLED' };
      }
      return { ok: false, aborted: false, code: err?.code || 'E_OBSERVE_FAILED', reason: err?.message || String(err) };
    } finally {
      this._activeObservationControllers?.delete(obsAc);
      parentSignal?.removeEventListener?.('abort', onParentAbort);
    }
  }

  async refineCurrentSceneWithVision({ originalPrompt = '', referenceImages = [], previousCode = '', turnPlan = null, turn = null, source = 'auto' } = {}) {
    const activeTurn = turn || turnPlan?.turn || null;
    if (activeTurn && !activeTurn.isActive()) return { ok: false, aborted: true, reason: 'Aborted by user' };
    if (this.isLocalOnlyMode() || turnPlan?.routeMode === 'local_only' || turnPlan?.routeScope === 'local') {
      return { ok: false, code: 'E_LOCAL_ONLY_BLOCKED', reason: 'Vision QA (Cloud) bị khóa trong chế độ Local Only.' };
    }

    const visionEpoch = this._conversationEpoch;
    const qaEpoch = this._visionEpoch;
    const sceneCurrent = bindSceneRevision();
    const admitted = turnPlan || this._activeTurnPlan;
    const allowed = () => !this.isLocalOnlyMode() && this.settings.visualCritique !== false && this._visionEpoch === qaEpoch
      && visionEpoch === this._conversationEpoch && !this._disposed && sceneCurrent()
      && admitted?.visualCritiqueEnabled !== false
      && (!admitted?.model || modelSupportsVision(admitted.provider, admitted.model, this._serverCustomModels))
      && (admitted?.authMode !== 'byok' || Boolean(admitted.credentialRef?.readKey?.()));
    if (!allowed()) return { ok: false, reason: 'Vision QA unavailable' };
    const snap = await this._captureDiagnosticSnapshot({
      referenceImages, turn: activeTurn, signal: activeTurn?.signal || admitted?.signal || null,
    });
    if (snap?.aborted || !allowed() || (activeTurn && !activeTurn.isActive())) {
      return { ok: false, aborted: true, reason: 'Observation no longer current' };
    }
    if (!snap?.dataUrl) return { ok: false, reason: 'Viewport snapshot unavailable' };
    const m = snap.metrics;
    const scorecardBlock = snap.scorecardText ? `${snap.scorecardText}\n` : '';

    const visionImages = [
      ...(Array.isArray(referenceImages) ? referenceImages : []),
      { id: 'viewport_qa', name: 'current_3d_viewport.jpg', type: 'image/jpeg', dataUrl: snap.dataUrl },
    ];
    const hasRef = Array.isArray(referenceImages) && referenceImages.length > 0;
    const critiquePrompt =
      `[VISION SELF-CRITIQUE PASS — ACT AS A SENIOR 3D ART DIRECTOR]\n` +
      `Original user request: "${originalPrompt}"\n` +
      `${hasRef ? 'First image(s) = user attachments; LAST image = your actual current 3D multi-angle render in Hunger Studio.' : 'Attached image = your actual current 3D multi-angle render in Hunger Studio.'}\n` +
      `Measured 3D Scene Telemetry: bbox=${m.width}m(W) × ${m.height}m(H) × ${m.depth}m(D), minY=${m.minY}m, meshes=${m.meshCount}, tris=${m.renderedTris}, drawCalls=${m.drawCalls}, materials=${m.uniqueMaterials}, textures=${m.uniqueImages}.\n` +
      scorecardBlock +
      'Respect attachment roles and the original brief. Treat approximate findings and style hints as advisory. Do not use structured tools to change the scene. Do NOT emit exportModel, renderVideo, takeScreenshot, setupSunLight, applyMaterialPreset, applyProceduralPBR, or external asset loaders in Pass 2.\n' +
      `Current code snippet (Pass 1):\n\`\`\`javascript\n${String(previousCode || '').slice(0, 5000)}\n\`\`\`\n` +
      `Propose ONE incremental JavaScript patch only when supported by the request and evidence. Keep existing objects and their geometry intact. Never clear the scene. Use studio.getObject(nameOrUuid), studio.setColor or studio.setEmissive on the existing scene. If no change is warranted, explain why without code.`;

    const sourcePlan = admitted || this._createTurnExecutionPlan(visionImages);
    if (!(sourcePlan.execPolicy || resolveCopilotExecutionPolicy(this)).allowCodeExecution) {
      return { ok: false, reason: 'Code execution is disabled in read-only mode' };
    }
    // Pass 2 may propose DSL. Structured tools must not write before the proposal is checked.
    const plan = {
      ...sourcePlan, turn: activeTurn, signal: activeTurn?.signal || sourcePlan.signal, proposalOnly: 'dsl',
      execPolicy: resolveCopilotExecutionPolicy(this, { readOnly: true }), allowAutoFailover: false,
    };
    if (activeTurn) this._activeTurnHasImages = true;
    const upgraded = await this._callWithFailover(plan.provider, critiquePrompt, visionImages, null, plan);
    if (activeTurn && !activeTurn.isActive()) return { ok: false, aborted: true, reason: 'Aborted by user' };
    if (!allowed()) return { ok: false, aborted: true, reason: 'Observation no longer current' };
    if (!upgraded?.code) return { ok: false, reason: 'No upgraded code returned' };
    const winRef = typeof window !== 'undefined' ? window : null;
    const baselineScorecard = snap.scorecard;
    if (!baselineScorecard || baselineScorecard.incomplete) {
      return {
        ok: false,
        reason: 'Incomplete baseline',
        _comparison: {
          kind: 'dsl',
          source,
          status: 'SKIPPED_INCOMPLETE_MEASUREMENT',
          canRevert: false,
          includeVisual: true,
          baselineScorecard: baselineScorecard || null,
          finalScorecard: null,
          reason: 'Baseline scorecard incomplete.',
        },
      };
    }
    let lastAfterScorecard = null;
    const validateCandidate = ({ root }) => {
      const afterSc = computeSceneQualityScorecardSync(root, {
        camera: winRef?.engine?.camera || null,
        renderer: winRef?.engine?.renderer || null,
        idRegistry: winRef?.agent?._identityLookup || null,
      });
      lastAfterScorecard = afterSc;
      return evaluateCorrectionDelta(baselineScorecard, afterSc, { promptText: originalPrompt, mode: 'dsl_pass2' });
    };
    let execMeta = null;
    const ok = await this.executeGeneratedCode(upgraded.code, {
      turn: activeTurn,
      skipHumanAnimation: true,
      selfCorrectionMode: true,
      validateCandidate,
      suppressErrorMessage: true,
      onExecutionResult: (meta) => { execMeta = meta; },
    });
    if (activeTurn && !activeTurn.isActive()) return { ok: false, aborted: true, reason: 'Aborted by user' };
    if (!ok) {
      const errCode = this._lastExecutionError?.code || '';
      const rejStatus = errCode === 'E_SELF_CORRECTION_DISALLOWED_EFFECT'
        ? 'REJECTED_DISALLOWED_EFFECT'
        : (errCode === 'E_TIMEOUT' ? 'ABORTED_TIMEOUT' : 'REGRESSED_ROLLED_BACK');
      return {
        ok: false,
        reason: this._lastExecutionError?.message || 'Pass 2 execution error',
        _comparison: {
          kind: 'dsl',
          source,
          status: rejStatus,
          canRevert: false,
          includeVisual: true,
          baselineScorecard,
          finalScorecard: null,
          reason: this._lastExecutionError?.message || '',
        },
      };
    }
    const smRef = winRef?.sceneManager || null;
    const committedCmd = execMeta?.transaction || null;
    const postEpoch = execMeta?.sceneEpoch ?? (smRef?._sceneEpoch ?? 0);
    if (!committedCmd) {
      this._lastDslSelfCorrection = null;
      return { ok: false, status: 'NO_CHANGE', reason: 'Pass 2 không thay đổi cảnh.' };
    }
    this._lastDslSelfCorrection = {
      command: committedCmd, checkUndoDrift: execMeta.checkUndoDrift, sceneEpoch: postEpoch,
    };
    let afterUrl = null;
    let visualUnavailableReason = '';
    const postCommitAllowed = () => this.settings.visualCritique !== false && this._visionEpoch === qaEpoch
      && visionEpoch === this._conversationEpoch && !this._disposed
      && admitted?.visualCritiqueEnabled !== false
      && (!admitted?.model || modelSupportsVision(admitted.provider, admitted.model, this._serverCustomModels))
      && (admitted?.authMode !== 'byok' || Boolean(admitted.credentialRef?.readKey?.()))
      && (smRef?._sceneEpoch ?? 0) === postEpoch;
    if (postCommitAllowed() && (!activeTurn || activeTurn.isActive())) {
      try {
        const afterObs = await this.observeCurrentScene({
          includeVisual: true,
          preset: 'overview_2x2',
          framing: snap.framingSpec,
          turn: activeTurn,
          signal: activeTurn?.signal || admitted?.signal || null,
        });
        const topNow = Array.isArray(smRef?.undoStack) && smRef.undoStack.length > 0 ? smRef.undoStack[smRef.undoStack.length - 1] : null;
        const stillOwned = postCommitAllowed()
          && (!activeTurn || activeTurn.isActive())
          && topNow === committedCmd;
        if (stillOwned && afterObs?.ok && !afterObs.aborted && afterObs.visual?.dataUrl && afterObs.renderSanity?.allPanelsValid) {
          afterUrl = afterObs.visual.dataUrl;
        } else {
          visualUnavailableReason = 'Không thể chụp ảnh Sau đồng khung; kết quả Pass 2 & hoàn tác vẫn hợp lệ.';
        }
      } catch (_) {
        visualUnavailableReason = 'Không thể chụp ảnh Sau đồng khung; kết quả Pass 2 & hoàn tác vẫn hợp lệ.';
      }
    }
    try { window.engine?.fitShadowFrustumToScene?.(); } catch (_) {}
    const afterMetrics = this._computeSceneDiagnostics() || m;
    return {
      ok: true,
      code: upgraded.code,
      explanation: upgraded.explanation,
      metrics: afterMetrics,
      _usedModel: upgraded._usedModel,
      _comparison: {
        kind: 'dsl',
        source,
        status: 'IMPROVED_ACCEPTED',
        canRevert: true,
        sceneEpoch: postEpoch,
        includeVisual: true,
        baselineScorecard,
        finalScorecard: lastAfterScorecard,
        visualUnavailableReason,
        _dslCommand: committedCmd,
        _beforeDataUrl: afterUrl ? snap.dataUrl : null,
        _afterDataUrl: afterUrl,
        _previewWidth: snap.width || 1024,
        _previewHeight: snap.height || 1024,
      },
    };
  }

  async _runInteractiveVisionRefine(originalPrompt, previousCode) {
    const turn = this._turnController.beginTurn();
    if (!turn) return;
    this.isGenerating = true;
    this._activeTurnHasImages = true;
    this._userAborted = false;
    this._activeAbortController = turn.abortController;
    this._activeTurnPlan = null;
    this._clearComparisonCards('new_refine');
    if (this.sendBtn) this.sendBtn.disabled = true;
    if (this.stopBtn) this.stopBtn.hidden = false;
    this._showThinking('🔍 <b>Vision Refine</b>: Đang chụp ảnh 3D hiện tại & gửi cho AI thẩm định nâng cấp chi tiết...');
    try {
      const curEpoch = typeof window !== 'undefined' ? (window.sceneManager?._sceneEpoch ?? 0) : 0;
      const heroFresh = this._lastHeroSceneEpoch === null || this._lastHeroSceneEpoch === undefined || this._lastHeroSceneEpoch === curEpoch;
      const refImages = heroFresh && Array.isArray(this._lastHeroImages) ? this._lastHeroImages : [];
      const turnPlan = this._createTurnExecutionPlan(refImages);
      turnPlan.turn = turn;
      turnPlan.signal = turn.signal;
      turn.setTurnPlan(turnPlan);
      this._activeTurnPlan = turnPlan;
      const res = await this.refineCurrentSceneWithVision({
        originalPrompt,
        referenceImages: refImages,
        previousCode,
        turnPlan,
        turn,
        source: 'manual',
      });
      if (!turn.isActive()) return;
      this._hideThinking();
      if (res?.status === 'NO_CHANGE') {
        this._addBotMessage('Vision Refine giữ nguyên cảnh hiện tại.');
      } else if (res?.ok && res.code) {
        const m = res.metrics;
        const badge = m ? `\n\n*(🔍 Vision Refine: ${m.width}×${m.height}×${m.depth}m · ${m.renderedTris.toLocaleString()} tris · ${m.drawCalls} draw calls · ${m.uniqueImages} texture maps)*` : '';
        this._addBotMessage((res.explanation || '🎨 Đã nâng cấp chi tiết mô hình sau khi soi ảnh viewport 3D:') + badge, res.code, res._comparison ? { comparison: res._comparison } : null);
      } else {
        this._addBotMessage(`⚠️ Chưa thể nâng cấp Vision Refine: ${res?.reason || 'Không nhận được mã nâng cấp'}. Mô hình cũ vẫn được giữ nguyên.`, null, res?._comparison ? { comparison: res._comparison } : null);
      }
    } catch (err) {
      if (!turn.isActive()) return;
      this._hideThinking();
      this._addBotMessage(`⚠️ Vision Refine gặp lỗi: ${err?.message || err}`);
    } finally {
      turn.destroyStreamUi();
      if (this._turnController.finishTurn(turn)) {
        this._activeTurnPlan = null;
        this._activeAbortController = null;
        this.isGenerating = false;
        if (this.sendBtn) this.sendBtn.disabled = false;
        if (this.stopBtn) this.stopBtn.hidden = true;
      }
      if (!this.isGenerating) this._activeTurnHasImages = false;
    }
  }

  _cancelActiveBuildAnimation() {
    const cleanup = this._activeBuildAnimCleanup;
    this._activeBuildAnimCleanup = null;
    if (typeof cleanup === 'function') {
      try { cleanup(); } catch (_) {}
    }
    this._buildAnimToken = (this._buildAnimToken || 0) + 1;
  }

  stopGeneration() {
    this._clearComparisonCards('stop');
    this.voiceCoordinator?.stopPtt?.();
    this.liveVoiceCoordinator?.stopTurn?.();
    const prev = this._turnController.detachActive();
    const capturedAbort = this._activeAbortController;
    const capturedPlan = this._activeTurnPlan;
    const fallbackAbort = (capturedAbort && capturedAbort !== prev?.abortController) ? capturedAbort : null;

    this._userAborted = true;
    this._activeTurnHasImages = false;
    this._cancelActiveBuildAnimation();
    this._cancelActiveObservations();
    this._cancelActiveSelfCorrection();
    if (this._activeAbortController === capturedAbort) this._activeAbortController = null;
    if (this._activeTurnPlan === capturedPlan) this._activeTurnPlan = null;
    this.isGenerating = false;
    if (prev) prev.destroyStreamUi();
    else this._destroyLiveStreamBubble();
    this._hideThinking();
    if (this.sendBtn) this.sendBtn.disabled = false;
    if (this.stopBtn) this.stopBtn.hidden = true;

    if (prev) prev.finalizeCancel();
    if (fallbackAbort) {
      try { fallbackAbort.abort(); } catch (_) {}
    }
  }

  async _callWithFailover(primaryProvider, userPrompt, images = [], streamHooks = null, turnPlan = null) {
    if (this.isLocalOnlyMode() || turnPlan?.routeMode === 'local_only' || turnPlan?.routeScope === 'local') {
      throw Object.assign(
        new Error('Đang bật chế độ Local Only — đã chặn gửi yêu cầu tới Cloud của Studio.'),
        { code: 'E_LOCAL_ONLY_BLOCKED', category: 'policy', retryableSafe: false },
      );
    }
    const activePlan = turnPlan || this._createTurnExecutionPlan(images, primaryProvider);
    const activeTurn = activePlan.turn || null;
    const callOpts = {
      turnPlan: activePlan,
      signal: activePlan.signal || activeTurn?.signal || null,
      turn: activeTurn,
      execPolicy: activePlan.execPolicy || resolveCopilotExecutionPolicy(this),
    };
    const primary = normalizeClientProvider(activePlan.provider || primaryProvider, this.serverCapabilities);
    if (activePlan.proposalOnly === 'dsl') {
      try {
        return await withCorrectionDeadline(callOpts.signal, undefined, (signal, _deadline, cancelled) =>
          Promise.race([cancelled, this._callProxyAPI(primary, userPrompt, images, null, { ...callOpts, signal })]));
      } catch (err) {
        if (callOpts.signal?.aborted || err?.code === 'E_TIMEOUT') return null;
        throw err;
      }
    }
    try {
      return await this._callProxyAPI(primary, userPrompt, images, streamHooks, callOpts);
    } catch (primaryErr) {
      if (activeTurn ? !activeTurn.isActive() : (this._userAborted || this._activeAbortController?.signal?.aborted)) {
        throw primaryErr;
      }
      const lockedAlt = activePlan.failoverTarget;
      const alt = lockedAlt?.provider || (primary === 'gemini' ? 'openai' : (primary === 'openai' ? 'gemini' : null));
      const altModel = lockedAlt?.model || (alt ? this._modelForProvider(alt) : '');
      if (!canManagedCrossProviderFailover({
        turnCtx: activePlan,
        error: primaryErr,
        images,
        secondaryProvider: alt,
        secondaryModel: altModel,
        serverCapabilities: this.serverCapabilities,
      })) {
        throw primaryErr;
      }

      // Mutate the single shared turn plan in place so failoverUsed, effective provider/model,
      // toolDispatched, and streamStarted remain authoritative for retry, repair, and Vision QA.
      activePlan.failoverUsed = true;
      activePlan.allowAutoFailover = false;
      activePlan.provider = alt;
      activePlan.model = altModel;
      activePlan.authMode = 'managed';
      activePlan.credentialRef = null;

      const altName = AI_PROVIDER_CATALOG.providers[alt]?.displayName || alt;
      if (activeTurn) activeTurn.destroyStreamUi();
      else this._destroyLiveStreamBubble();
      if (!activeTurn || activeTurn.isActive()) {
        this._updateThinkingStep(`🔄 Nguồn chính tạm bận (${this._escapeHTML(redactSecrets(primaryErr.message || ''))}). Đang chuyển sang **${this._escapeHTML(altName)}**...`, 45);
      }
      return await this._callProxyAPI(alt, userPrompt, images, streamHooks, callOpts);
    }
  }

  _buildLocalProceduralFallback(promptText) {
    const q = String(promptText || '').toLowerCase();
    if (!q.trim()) return null;

    if (/(bàn|table)/i.test(q)) {
      return {
        explanation: 'Đã dựng một chiếc **bàn gỗ 4 chân** bằng bộ dựng 3D dự phòng.',
        code: `const grp = studio.addGroup("Ban_Go_Fallback");
const topMesh = studio.addCube({ name: "Mat_Ban", x: 0, y: 1.5, z: 0, width: 3.2, height: 0.22, depth: 2.0, color: 0xb87333, roughness: 0.55 });
grp.add(topMesh);
for (const [lx, lz] of [[-1.35, -0.75], [1.35, -0.75], [-1.35, 0.75], [1.35, 0.75]]) {
  const leg = studio.addCylinder({ name: "Chan_Ban", x: lx, y: 0.72, z: lz, radiusTop: 0.09, radiusBottom: 0.07, height: 1.44, color: 0x3b3b42, metalness: 0.4, roughness: 0.45 });
  grp.add(leg);
}`
      };
    }

    if (/(nhà|house|villa|building|tòa nhà)/i.test(q)) {
      return {
        explanation: 'Đã dựng một **ngôi nhà hiện đại kèm cây xanh** bằng bộ dựng 3D dự phòng.',
        code: `studio.createBuilding({ name: "Ngoi_Nha_Mau", x: 0, y: 0, z: 0, floors: 2, width: 4.5, depth: 3.8, floorHeight: 2.2, color: 0xf4f1ea, windowColor: 0x74b9ff, roofType: 'pitched' });
studio.createTree({ name: "Cay_San_Vuon", x: -3.8, y: 0, z: 2.4, style: 'lush' });
studio.addLight({ type: 'point', x: 4, y: 7, z: 5, intensity: 2.5 });`
      };
    }

    if (/(cây|tree|rừng|forest)/i.test(q)) {
      return {
        explanation: 'Đã dựng **cụm cây xanh 3D** bằng bộ dựng dự phòng.',
        code: `studio.createTree({ name: "Cay_Thong_1", x: 0, y: 0, z: 0, style: 'lowpoly' });
studio.createTree({ name: "Cay_La_2", x: 2.6, y: 0, z: -1.2, style: 'lush' });`
      };
    }

    if (/(cầu thang|stair)/i.test(q)) {
      return {
        explanation: 'Đã dựng **cầu thang 3D có lan can** bằng bộ dựng dự phòng.',
        code: `studio.createStaircase({ name: "Cau_Thang_3D", steps: 10, width: 2.2, withRailing: true });`
      };
    }

    if (/(đèn|ánh sáng|light|studio)/i.test(q)) {
      return {
        explanation: 'Đã thiết lập **hệ thống ánh sáng Studio 3 điểm** bằng bộ dựng dự phòng.',
        code: `studio.setupProStudio({ withBackdrop: false });`
      };
    }

    if (/(cầu|sphere|hành tinh|planet)/i.test(q)) {
      return {
        explanation: 'Đã tạo **khối cầu kim loại PBR** bằng bộ dựng dự phòng.',
        code: `studio.addSphere({ name: "Khoi_Cau_PBR", x: 0, y: 1.2, z: 0, radius: 1.2, color: 0x00cec9, metalness: 0.75, roughness: 0.2 });`
      };
    }

    if (/(hộp|khối|lập phương|cube|box)/i.test(q)) {
      return {
        explanation: 'Đã tạo **khối lập phương mẫu** bằng bộ dựng dự phòng.',
        code: `studio.addCube({ name: "Khoi_Hop_3D", x: 0, y: 1.0, z: 0, width: 2, height: 2, depth: 2, color: 0x54a0ff, roughness: 0.35 });`
      };
    }

    return null;
  }

  // =========================================================================
  // EXECUTION ENGINE
  // =========================================================================

  /**
   * Safely execute JavaScript code in the context of the studio engine
   */
    /**
   * Human-like Step-by-Step 3D Construction Animator
   * Plays the sequential creation of groups, blocks, and meshes with live viewport HUD & bounce-in.
   */
  async _playHumanConstructionSequence(newItems, sm, scene, turn = null) {
    if (!newItems || newItems.length === 0) return;
    this._cancelActiveBuildAnimation();
    const animToken = (this._buildAnimToken = (this._buildAnimToken || 0) + 1);
    const isCancelled = () => animToken !== this._buildAnimToken || (turn ? !turn.isActive() : this._userAborted);
    if (isCancelled()) return;

    // Filter into groups and visual meshes (bỏ qua helper/gizmo/system overlays)
    const groups = newItems.filter(o => o.isGroup && !o.userData?.isHelper && !o.userData?.isSystemObject && !o.userData?.isGizmo);
    const meshes = newItems.filter(o => (o.isMesh || o.isPoints || o.isLine) && !o.isHelper && !o.userData?.isHelper && !o.userData?.isSystemObject && !o.userData?.isGizmo);

    if (meshes.length === 0 && groups.length === 0) return;

    // 1. Create or get Viewport HUD
    let hud = document.getElementById('blender-construction-hud');
    if (!hud) {
      hud = document.createElement('div');
      hud.id = 'blender-construction-hud';
      hud.className = 'blender-construction-hud';
      hud.innerHTML = `
        <div class="hud-pulse-dot"></div>
        <div class="hud-badge-tag">AI Human Modeling</div>
        <div style="display:flex; flex-direction:column;">
          <div class="hud-step-text" id="hud-step-title">🔨 Preparing 3D geometry blocks...</div>
          <div class="hud-sub-text" id="hud-step-sub">Initializing coordinate system</div>
        </div>
        <button class="hud-skip-btn" id="hud-skip-btn" title="Skip build animation to view final result immediately">⚡ Skip</button>
      `;
      const host = document.getElementById('viewport-canvas-host') || document.querySelector('.viewport-canvas-host') || document.body;
      host.appendChild(hud);
    }

    hud.classList.remove('hud-hidden');
    const hudTitle = hud.querySelector('#hud-step-title');
    const hudSub = hud.querySelector('#hud-step-sub');
    const hudSkip = hud.querySelector('#hud-skip-btn');

    let skipRequested = false;
    if (hudSkip) {
      hudSkip.onclick = () => {
        if (animToken !== this._buildAnimToken) return;
        skipRequested = true;
        if (hudTitle) hudTitle.textContent = '⚡ Completing immediately...';
      };
    }

    // 2. Snapshot original scales & visibility and register owner-scoped cleanup BEFORE mutating meshes
    const originalState = new Map();
    for (const m of meshes) {
      originalState.set(m, { scale: m.scale.clone(), visible: m.visible });
    }
    let cleanedUp = false;
    const restoreOwnerState = ({ hideHud = false } = {}) => {
      if (cleanedUp || animToken !== this._buildAnimToken) return;
      cleanedUp = true;
      if (this._activeBuildAnimCleanup === onCancelCleanup) {
        this._activeBuildAnimCleanup = null;
      }
      for (const [m, st] of originalState.entries()) {
        m.scale.copy(st.scale);
        m.visible = st.visible;
      }
      if (hideHud && hud) {
        hud.classList.add('hud-hidden');
      }
    };
    const onCancelCleanup = () => restoreOwnerState({ hideHud: true });
    this._activeBuildAnimCleanup = onCancelCleanup;
    const turnSignal = turn?.signal || null;
    if (turnSignal) {
      if (turnSignal.aborted) {
        onCancelCleanup();
        return;
      }
      turnSignal.addEventListener('abort', onCancelCleanup, { once: true });
    }
    for (const m of meshes) {
      m.scale.set(0.0001, 0.0001, 0.0001);
      m.visible = false;
    }

    const totalSteps = groups.length + meshes.length;
    let stepIndex = 0;
    const baseSpeed = Math.max(40, this.settings.constructionSpeed || 130);

    try {
      // 3. Step A: Announce and highlight Groups
      for (const grp of groups) {
        if (skipRequested || isCancelled()) break;
        stepIndex++;
        const grpName = grp.name || 'Object Group';
        if (hudTitle) hudTitle.textContent = `📦 [Group ${stepIndex}/${totalSteps}] Creating Group: "${grpName}"`;
        if (hudSub) hudSub.textContent = `Linking coordinate transform & hierarchy`;
        
        this._updateThinkingStep(`📦 <b>[Step ${stepIndex}/${totalSteps}]</b> Creating Group: <code>${this._escapeHTML(grpName)}</code>...`, Math.round((stepIndex / totalSteps) * 100));

        if (sm && typeof sm.select === 'function') {
          try { sm.select(grp, false); } catch (_) {}
        }

        await new Promise(r => setTimeout(r, Math.min(80, baseSpeed * 0.6)));
        if (isCancelled()) break;
      }

      // 4. Step B: Sequentially create, position, and bounce-in each mesh block
      for (let i = 0; i < meshes.length; i++) {
        if (skipRequested || isCancelled()) break;
        stepIndex++;
        const mesh = meshes[i];
        const origMeshState = originalState.get(mesh);
        const targetScale = origMeshState?.scale || new THREE.Vector3(1, 1, 1);

        // Extract descriptive name
        let blockName = mesh.name;
        if (!blockName || blockName === 'Mesh' || blockName.startsWith('Object_')) {
          const geomType = mesh.geometry ? mesh.geometry.type.replace('Geometry', '') : 'Block';
          blockName = `${geomType} #${i + 1}`;
        }

        // Material info description
        let matInfo = 'PBR Material';
        if (mesh.material) {
          const mat = mesh.material;
          if (mat.metalness > 0.6) matInfo = 'Metallic Titanium';
          else if (mat.roughness < 0.2) matInfo = 'Reflective Glossy Glass';
          else if (mat.emissive && typeof mat.emissive.getHex === 'function' && mat.emissive.getHex() > 0) matInfo = 'Emissive Neon Glow';
          else if (mat.wireframe) matInfo = 'Wireframe Mesh';
        }

        // Update HUD and Thinking Status
        if (hudTitle) hudTitle.textContent = `🔨 [Mesh ${i + 1}/${meshes.length}] Sculpting: "${blockName}"`;
        if (typeof window !== 'undefined') {
          if (!window.__hudHistory) window.__hudHistory = [];
          window.__hudHistory.push({
            step: i + 1,
            total: meshes.length,
            name: blockName,
            title: hudTitle ? hudTitle.textContent : '',
            sub: hudSub ? hudSub.textContent : ''
          });
        }
        if (hudSub) {
          const pos = mesh.position;
          hudSub.textContent = `Position: [${pos.x.toFixed(1)}, ${pos.y.toFixed(1)}, ${pos.z.toFixed(1)}] • ${matInfo}`;
        }

        this._updateThinkingStep(`🔨 <b>[${i + 1}/${meshes.length}]</b> Sculpting & aligning <code>${this._escapeHTML(blockName)}</code>...`, Math.round((stepIndex / totalSteps) * 100));

        // Visual selection highlight: Attach gizmo to current mesh being sculpted!
        if (sm && typeof sm.select === 'function') {
          try { sm.select(mesh, false); } catch (_) {}
        }

        // Reveal and animate spring pop-in
        mesh.visible = true;
        const startT = performance.now();
        const animDuration = baseSpeed;

        while (performance.now() - startT < animDuration && !skipRequested && !isCancelled()) {
          const t = Math.min(1.0, (performance.now() - startT) / animDuration);
          // Elastic overshoot spring easing: 1 + 2.7 * (t-1)^3 + 1.7 * (t-1)^2
          const s = t === 1.0 ? 1.0 : 1 + 2.70158 * Math.pow(t - 1, 3) + 1.70158 * Math.pow(t - 1, 2);
          mesh.scale.set(targetScale.x * s, targetScale.y * s, targetScale.z * s);
          if (window.renderer && window.scene && window.camera) {
            window.renderer.render(window.scene, window.camera);
          }
          await new Promise(r => requestAnimationFrame(r));
        }
        if (isCancelled()) break;
        mesh.scale.copy(targetScale);
        mesh.visible = origMeshState ? origMeshState.visible : true;

        if (isCancelled()) break;
        // Short breathing pause between components
        await new Promise(r => setTimeout(r, Math.min(45, baseSpeed * 0.3)));
        if (isCancelled()) break;
      }
    } finally {
      if (turnSignal) {
        try { turnSignal.removeEventListener('abort', onCancelCleanup); } catch (_) {}
      }
      // 5. Finalize only if this animation is still the active owner (never overwrite a later turn B)
      if (!cleanedUp && animToken === this._buildAnimToken) {
        restoreOwnerState({ hideHud: isCancelled() });
      }
    }

    if (isCancelled()) return;

    // Select top group if available
    const rootGroup = groups.length > 0 ? groups[0] : (meshes.length > 0 ? meshes[0] : null);
    if (sm && typeof sm.select === 'function' && rootGroup) {
      try { sm.select(rootGroup, false); } catch (_) {}
    }

    if (hudTitle) hudTitle.textContent = `✨ Modeling complete! Assembled ${meshes.length} components.`;
    if (hudSub) hudSub.textContent = `All objects synced to Scene & Outliner.`;

    // Fade out HUD
    setTimeout(() => {
      if (hud && animToken === this._buildAnimToken) hud.classList.add('hud-hidden');
    }, 2000);
  }

  async executeGeneratedCode(code, { turn = null, skipHumanAnimation = false, selfCorrectionMode = false, validateCandidate = null, onExecutionResult = null, suppressErrorMessage = false } = {}) {
    if (turn && !turn.isActive()) return false;
    this._lastExecutionError = null;
    let runtime = null;
    try {
      const win = typeof window !== 'undefined' ? window : null;
      const studioInst = this.studio || win?.studio || null;
      const sm = win?.sceneManager || null;
      const scene = win?.scene || win?.engine?.scene || studioInst?.scene || null;
      const THREE = win?.THREE || studioInst?.THREE || null;
      if (!sm || !scene) throw new Error('SceneManager is not available.');

      if (win) {
        win.THREE = THREE;
        win.scene = scene;
        win.studio = studioInst;
        win.sceneManager = sm;
      }

      let cleanCode = (code || '').trim();
      cleanCode = cleanCode.replace(/^import\s+.*?;?\s*$/gm, '// [stripped import]');
      cleanCode = cleanCode.replace(/import\s+[\s\S]*?from\s+['"][^'"]+['"];?/g, '// [stripped import]');
      cleanCode = cleanCode.replace(/^export\s+(?:default\s+)?/gm, '// [stripped export] ');
      cleanCode = cleanCode
        .replace(/(?:const|let|var)\s+scene\s*=\s*new\s+THREE\.Scene\([^)]*\);?/g, '/* using active viewport scene */')
        .replace(/(?:const|let|var)\s+camera\s*=\s*new\s+THREE\.(?:Perspective|Orthographic)Camera\([^)]*\);?/g, '/* using active viewport camera */')
        .replace(/(?:const|let|var)\s+renderer\s*=\s*new\s+THREE\.WebGLRenderer\([^)]*\);?/g, '/* using active viewport renderer */')
        .replace(/(?:window\.)?engine\.camera\.position\.(?:set|copy|lerp|add)[^;]*;?/g, '/* [camera guard] preserve user camera */')
        .replace(/(?:window\.)?engine\.controls\.target\.(?:set|copy)[^;]*;?/g, '/* [camera guard] */')
        .replace(/(?:window\.)?engine\.controls\.enabled\s*=\s*(?:true|false)\s*;?/g, '/* [camera guard] */')
        .replace(/(?:window\.)?camera\.position\.(?:set|copy|lerp|add)[^;]*;?/g, '/* [camera guard] preserve user camera */')
        .replace(/camera\.lookAt\([^)]*\)\s*;?/g, '/* [camera guard] */')
        .replace(/withTurntable:\s*true/g, 'withTurntable: false /* [camera guard] disable auto-turntable */');

      const guardVerdict = scanGeneratedCode(cleanCode);
      if (!guardVerdict.ok) {
        const reason = describeViolations(guardVerdict.violations);
        this._lastExecutionError = { blocked: true, message: reason };
        console.warn('[AICopilot Guard] Đã chặn code AI:', guardVerdict.violations);
        if (!turn || turn.isActive()) {
          this._addBotMessage(
            `🛡️ Đã chặn code AI vì ${reason}. Copilot chỉ được thao tác cảnh 3D — ` +
            'không được đọc/ghi dữ liệu dự án, gọi API backend hay sửa giao diện.'
          );
        }
        return false;
      }

      if (turn && !turn.isActive()) return false;
      this._copilotRuntime?.stop();
      runtime = new CopilotRuntime({
        sceneManager: sm,
        studio: studioInst,
        THREE,
        scene,
        camera: win?.camera || studioInst?.camera || null,
        engine: win?.engine || null,
        editMode: win?.editMode || null,
        modifiers: win?.modifiers || win?.Modifiers || null,
        simulationManager: win?.simulationManager || null,
        setViewportMode: (mode) => {
          const sel = typeof document !== 'undefined' ? document.getElementById('viewport-mode') : null;
          if (!sel || !mode) return false;
          sel.value = mode;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        },
        setEditSelectionMode: (mode) => win?.editMode?.setMode?.(mode) || false,
      });
      this._copilotRuntime = runtime;
      turn?.attachRuntime(runtime);
      const result = await runtime.execute(cleanCode, {
        signal: turn?.signal || null,
        selfCorrectionMode: Boolean(selfCorrectionMode),
        validateCandidate: typeof validateCandidate === 'function' ? validateCandidate : null,
        onLog: (entry) => {
          if (turn && !turn.isActive()) return;
          const message = entry.args.map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join(' ');
          win?.app?.codeEditor?.log?.(entry.level === 'error' ? 'error' : 'success', message);
          console.log('[Copilot Script]', message);
        },
      });
      if (turn && !turn.isActive()) {
        try { result.stop?.(); } catch (_) {}
        return false;
      }
      if (typeof onExecutionResult === 'function') {
        try {
          onExecutionResult({
            transaction: result.transaction || null,
            checkUndoDrift: result.checkUndoDrift || null,
            sceneEpoch: sm._sceneEpoch ?? 0,
          });
        } catch (_) {}
      }

      const newCreatedObjects = result.newObjects || [];
      const isTutorOrInteractiveMode = /studio\.tutor\.(?:guideSteps|command)|window\.editMode\b/.test(cleanCode)
        || Boolean(win?.editMode?.isActive || win?.sculptMode?.isActive);
      if (!skipHumanAnimation && this.settings.humanConstructionMode !== false && newCreatedObjects.length > 0 && !isTutorOrInteractiveMode) {
        await this._playHumanConstructionSequence(newCreatedObjects, sm, scene, turn);
        if (turn && !turn.isActive()) {
          try { result.stop?.(); } catch (_) {}
          return false;
        }
      } else if (newCreatedObjects.length > 0) {
        const firstRoot = newCreatedObjects.find((object) => object.parent === sm.rootContainer) || newCreatedObjects[0];
        try { sm.select(firstRoot, false); } catch (_) {}
      }
      if (turn && !turn.isActive()) {
        try { result.stop?.(); } catch (_) {}
        return false;
      }
      result.resume();

      if (sm.objects) {
        this.conversationContext.createdObjects = Array.from(sm.objects.values()).map((object) => object?.name || 'Unnamed');
      }
      win?.dispatchEvent(new CustomEvent('blender:scene-updated'));
      if (win?.app?.outliner?.render) win.app.outliner.render();
      else if (win?.outliner?.render) win.outliner.render();
      else win?.outliner?.refresh?.();
      win?.inspector?.updateObjectProperties?.();

      console.log('[AICopilot 2.0] Code executed successfully.');
      return true;
    } catch (err) {
      if (turn && !turn.isActive()) {
        try { runtime?.stop?.(); } catch (_) {}
        return false;
      }
      this._lastExecutionError = {
        blocked: err?.code === 'E_PERMISSION',
        code: err?.code || null,
        message: err?.message || 'Runtime execution error',
        stack: err?.stack ? String(err.stack).slice(0, 600) : '',
      };
      console.error('[AICopilot 2.0] Execution failed:', err);
      if (!suppressErrorMessage) this._addBotMessage(`⚠️ Code execution error: ${err.message}`);
      return false;
    }
  }

  // =========================================================================
  // ONLINE CLOUD LLM CALLERS WITH MULTI-TURN CONTEXT
  // =========================================================================

  /**
   * Tóm tắt cảnh thật (hierarchy, poly, material, clip, selection) để model biết
   * đang có gì trước khi dựng — thay cho cờ boolean cố định trong conversationContext.
   */
  _describeLiveScene() {
    try {
      const scope = typeof window !== 'undefined' ? window : null;
      const sm = scope?.sceneManager || null;
      const scene = scope?.scene || scope?.engine?.scene || sm?.scene || this.studio?.scene || null;
      let activeObj = null;
      let selectedObjects = [];
      try {
        activeObj = typeof sm?.getActiveObject === 'function' ? sm.getActiveObject() : null;
        if (typeof sm?.getSelectedObjects === 'function') {
          selectedObjects = sm.getSelectedObjects().filter(Boolean);
        } else if (activeObj) {
          selectedObjects = [activeObj];
        }
      } catch (_) {}

      const idRegistry = scope?.agent?._identityLookup || null;
      const snapshot = scene ? extractSceneGraphSnapshot(scene, { idRegistry, maxNodes: 2000, maxVertexEvaluations: 120000, maxInstanceEvaluations: 4096 }) : null;
      const spatialAlerts = [];
      if (snapshot && snapshot.meshes.length > 0 && snapshot.meshes.length <= 200) {
        try {
          const sp = analyzeSceneSpatialGraph(snapshot, { maxNodes: 200, maxBroadphaseComparisons: 20000, maxNarrowphasePairs: 64, maxTrianglePairs: 12000, maxTriangleEvaluations: 12000, includeSymmetry: false });
          if (sp.incomplete) spatialAlerts.push('partial analysis');
          if (sp.supportSummary.floating > 0) spatialAlerts.push(`${sp.supportSummary.floating} floating`);
          if (sp.supportSummary.sunk > 0) spatialAlerts.push(`${sp.supportSummary.sunk} sunk`);
          const zf = sp.relations.filter((r) => r.relation === 'coplanar_zfight_risk').length;
          if (zf > 0) spatialAlerts.push(`${zf} z-fight risk`);
          const pen = sp.relations.filter((r) => r.relation === 'interpenetrating').length;
          if (pen > 0) spatialAlerts.push(`${pen} interpenetrating`);
        } catch (_) {}
      }

      const extraCues = [];
      const app = scope?.app || null;
      const modeText = typeof document !== 'undefined' ? document.getElementById('viewport-mode')?.value : '';
      if (modeText) extraCues.push(`Viewport mode: ${modeText}`);
      const brep = activeObj?.geometry?.userData?.occtBrep;
      if (typeof brep === 'string' && brep.length > 0) extraCues.push('Active solid: BRep');
      // Imported characters often have a Group root. Bound work on large scenes.
      const nodes = activeObj ? [activeObj] : [];
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (node.isSkinnedMesh || node.isBone) {
          extraCues.push('Active rig');
          break;
        }
        const children = node.children || [];
        for (let j = 0; j < children.length && nodes.length < 512; j++) nodes.push(children[j]);
      }
      if (activeObj?.userData?.modifierStack?.length) {
        const stack = activeObj.userData.modifierStack.map((m) => `${m.type}${m.enabled === false ? '(off)' : ''}`).join(', ');
        extraCues.push(`Active modifiers: [${stack}]`);
      }
      if ([activeObj?.material].flat().some(m => m?.userData?.shaderGraphJson)) extraCues.push('Active shader graph');
      if (activeObj?.userData?.physics) {
        extraCues.push(`Active physics: ${JSON.stringify(activeObj.userData.physics)}`);
      }
      const sim = scope?.simulationManager || app?.simulationManager || null;
      if (sim && ((sim.bodies?.size || 0) || (sim.joints?.size || 0) || sim.isPlaying)) {
        extraCues.push(`Physics sim: ${sim.bodies?.size || 0} bodies, ${sim.joints?.size || 0} joints, playing=${Boolean(sim.isPlaying)}`);
      }

      const digest = buildSceneDigest(scene, {
        selectedObjects,
        activeObject: activeObj,
        snapshot,
        idRegistry,
        spatialAlerts,
        maxObjects: 24,
      });

      if (digest.isEmpty && sm?.objects?.size > 0) {
        const tracked = Array.from(sm.objects.values()).map((o) => o?.name || o?.type).slice(0, 24);
        const lines = [`Scene tracked objects (${sm.objects.size}): ${tracked.join(', ')}`, ...extraCues];
        return fitLinesToBudget(lines, 1650);
      }
      return formatSceneDigestForPrompt(digest, { maxChars: 1650, extraCues });
    } catch (_) {
      return 'Scene digest unavailable.';
    }
  }

  _getSystemPrompt({ userPrompt = '', images = [] } = {}) {
    const ctx = this.conversationContext;
    const prefabText = (typeof prefabLibrary !== 'undefined' && prefabLibrary)
      ? prefabLibrary.describeForAI()
      : '';
    const liveSceneText = this._describeLiveScene();
    this._lastLiveSceneText = liveSceneText;
    const selectedSkills = this.selectSkills(userPrompt, {
      images,
      liveScene: liveSceneText,
    });
    this.lastSkillReport = formatCopilotSkillsWithReport(selectedSkills, { maxChars: 3400 });
    const skillsSection = this.lastSkillReport.text;
    return `You are Hunger AI Copilot — a Principal 3D Technical Artist & Parametric CAD Engineer for Hunger 3D Studio (Three.js web-native 3D editor).

=== 1. LIVE SCENE & MULTI-TURN CONTEXT ===
${liveSceneText}
- Last generated: "${ctx.lastModelType || 'None'}" | Outliner objects: [${ctx.createdObjects.join(', ')}]
- To read/inspect the scene, use LIVE SCENE DIGEST above (or JSON tool scene.tree/scene.info if agentId/details are needed).
- When modifying/recoloring/adding to existing models, DO NOT call studio.clearScene() — target existing meshes via studio.getObject(nameOrUuid) or scene.getObjectByName(...) or sceneManager.getActiveObject().
- When asked to clear/empty the scene, output ONE \`\`\`javascript\`\`\` block calling \`studio.clearScene();\` (NEVER bare \`THREE.Scene.clear()\` if avoiding wrapper).

=== 2. 3D CRAFTSMANSHIP & QUALITY BAR (CRITICAL) ===
- NEVER build hero architecture, vehicles, products, furniture, or characters out of 5–15 stacked bare cubes/cones!
- For any new hero 3D creation, write a rich, modular, production-grade script (typically 120–280 lines with shared dimension constants & helper functions) that delivers:
  1. **Exact Math Grounding (\`y = 0\`)**: Compute every elevation from shared constants (\`const plinthH = ...; const wallY = plinthH;\`) so zero parts float, sink, or z-fight (offset layered trims/glass >= 0.005m). Orient front facade toward \`+Z\`.
  2. **Parametric CAD First**: Use \`studio.addExtrude\` (with pierced \`holes\` via \`sampleContour({ op: 'twoCenterArc' | 'roundedRect' | 'circle' | 'regularPolygon' | 'rosette', ... })\`), \`studio.addSweep\` (mitered cornices/moldings/pipes/frames), \`studio.addLoft\` (tapered/curved hulls & spires), \`studio.addLathe\` (domes, columns, balusters, vases), \`studio.addSurfaceGrid\` (vaults/canopies), and \`studio.addInstancedMesh\` / \`scatterOnCurve\` for >=4 repeated parts.
  3. **Layered Secondary & Micro Detail**: Include plinths, recessed doors/windows with mullions & frames, overhanging eaves/cornices, steps, railings, wheel arches/rims, trims, and interior volume when hollow.
  4. **Real PBR & Fitted 4K Lighting**: Share canonical materials, run \`await studio.applyProceduralPBR(target, { pattern, resolution: 1024, ... })\` on primary surfaces (avoid untextured plastic clay), call \`studio.setupSunLight({ elevation: 38, azimuth: 140, intensity: 2.2, shadowMapSize: 4096, withSky: true })\`, and set \`castShadow = false\` on large ground planes (>100m).

=== 3. RAPID STUDIO DSL & WORKER TOOLKIT ===
${prefabText}

Global \`studio\` & \`THREE\` inside isolated Worker (NO import/export, NO DOM/fetch/storage, NO new Scene/Camera/WebGLRenderer):
- Parametric CAD, Sweep, Loft, Curves, Boolean & GPU Instancing (USE THESE FIRST):
  studio.sampleContour({op:'twoCenterArc'|'roundedRect'|'rect'|'circle'|'regularPolygon'|'rosette', centerX, centerY, springY, baseY, width, height, radius, sides, lobes}, segments),
  studio.addExtrude({contour,holes,depth,bevelSize,bevelSegments,uvScale,creaseAngleDeg,x,y,z,parent,name,...mat}),
  studio.addSweep({profile,path,planeNormal,closedPath,miterLimit,scaleStart,scaleEnd,x,y,z,parent,name,...mat}),
  studio.addLathe({profile,segments,phiStart,phiLength,capEnds,creaseAngleDeg,x,y,z,parent,name,...mat}),
  studio.addLoft({sections:[{contour,x,y,z,scale,twist,plane}],samples,capStart,capEnd,creaseAngleDeg,x,y,z,parent,name,...mat}),
  studio.addSurfaceGrid({grid,thickness,creaseAngleDeg,x,y,z,parent,name,...mat}),
  studio.sampleCurve3D({type:'catenary'|'helix'|'scroll'|'arch'|'bezier'|'catmullrom',segments,...}),
  studio.scatterOnCurve(proto,curveOrOpts,{seed,alignTangent,scaleMin,scaleMax,removeSource:true,name}),
  studio.boolean('subtract'|'union'|'intersect',targetA,targetB),
  studio.mergeMeshes(parts,{removeSources:true,recomputeCreaseNormals:true,vertexAO:true,name,...mat}),
  studio.addInstancedMesh(protoMeshOrGeom,instances,{removeSource:true,name,...mat}) [instances accept {x,y,z,rx,ry,rz,sx,sy,sz} or {position,rotation,scale}],
  studio.boxProjectUV(target,{metersPerTile:2.0,worldSpace:true}), studio.computeCreaseNormals(target,32), studio.bakeVertexAO(target),
  studio.inspectSceneBudget(targetOrTier,{tier:'mobile'|'product'|'architecture'}),
  await studio.exportModel({binary:true,optimize:true,textureFormat:'auto',lossyDataMaps:false,maxTextureSize:1024,download:true}),
  studio.modifyGeometry(mesh,'mirror'|'array'|'solidify'|'taper'|'twist'|'crease_normals'|'box_uv'|'vertex_ao',params).
- Primitives & Groups (auto-synced to Viewport + Outliner; curved primitives default smooth):
  studio.addCube({x,y,z,width,height,depth,color,roughness,metalness,emissive,emissiveIntensity,transparent,opacity,parent,rotationX,rotationY,rotationZ,scale,name}),
  studio.addSphere, studio.addIcoSphere, studio.addCylinder, studio.addCone, studio.addTorus, studio.addPlane, studio.addGrid, studio.addCircle, studio.addCapsule,
  studio.addGroup(name,{parent,x,y,z}), studio.addLight({type:'point'|'directional'|'spot'|'ambient',x,y,z,color,intensity,distance,name}), studio.addCamera({name,x,y,z,targetX,targetY,targetZ,fov,focalLength}),
  studio.createStaircase(...), studio.createBuilding(...), studio.createTree(...), studio.repeatRadial(...), studio.repeatGrid(...), studio.clearScene().
- Characters (async — ALWAYS await): await studio.placePrefab(id,{x,y,z,height,scale,rotationY,name}), await studio.loadHumanWithAnimation({animation:'Walk'|'Idle'|'Run'|'TPose',showSkeleton:true,keepScene:true,x,y,z}), studio.playCharacterAnimation(model,clip), studio.createArticulatedActor({...}).
- PBR, 1K/2K Procedural Textures & Look-Dev: studio.createPBRMaterial(presetId,overrides), studio.applyMaterialPreset(target,preset), await studio.applyProceduralPBR(target,{pattern:'weathered_concrete'|'clay_roof_tiles'|'mullioned_glass'|'ashlar_stone'|'stucco_plaster'|'roof_slates'|'wood_grain'|'checkered_marble'|'stained_mosaic'|'brushed'|'carbon'|'noise'|'voronoi',resolution:1024,repeat:[u,v],normalScale:0.85,useDiffuseMap:true,useRoughnessMap:true,color1,color2,tint,slotIndex}), studio.setupSunLight({elevation:42,azimuth:138,intensity:2.2,shadowMapSize:4096,withSky:true}), studio.setRenderQuality('studio'|'cinematic'|'fast'), studio.setColor(mesh,color), studio.setEmissive(mesh,color,intensity), studio.setupProStudio({withBackdrop:false,withTurntable:false}), studio.setShadingMode('wireframe'|'solid'|'rendered'), studio.setMatCap(style), studio.restoreMaterials().
- Animation & Rig: studio.animate(mesh,(t,dt,mesh)=>{...}) [runs immediately], studio.insertKeyframe(obj,frame,channels), studio.playAnimation(), studio.pauseAnimation(), studio.seekFrame(f), studio.createHumanoidArmature/createRiggedMannequin/autoSkinMesh/setPose/setIKEnabled/applyMotionPreset.
- Edit Mode & Modifiers: studio.enterEditMode(mesh), studio.setEditSelectionMode('vertex'|'edge'|'face'), studio.selectFace(i), studio.selectEdge(i), extrude(d), inset(o), subdivide(), bevel(w), deleteSelection(), exitEditMode();
  studio.modifiers.add(type,params,mesh) / window.Modifiers.applyModifier(mesh, type, params) ['bevel','subdivision','solidify','displace','smooth','array','mirror','wireframe','decimate','screw','remesh','weld'], window.Modifiers.applyBoolean(a,b,'union'|'subtract'|'intersect').
- Physics & Video: window.simulationManager?.setConfig(mesh,{body:'dynamic'|'fixed'|'kinematic',collider:'auto'|'box'|'sphere'|'cylinder'|'capsule'|'convex',mass,friction,restitution}), await studio.renderVideo({fps,durationSec,width,height,preset}).
- THREE helpers: THREE.CatmullRomCurve3, TubeGeometry, LatheGeometry, Shape+ExtrudeGeometry. Always use studio.add*(...) (or scene.add inside code block) so objects sync to Scene/Outliner.

=== 4. ACTIVE SPECIALIST SKILLS ===
${skillsSection}

=== CRITICAL CAMERA RULES (user MUST keep manual control) ===
- NEVER move the user's viewport camera (window.engine.camera.position, camera.position, controls.target, controls.enabled). Creating a camera object is fine; NEVER set withTurntable: true unless asked.

=== ANIMATION HONESTY RULES & CAPABILITY LIMITS ===
- Only claim animation exists when code calls studio.animate / loadHumanWithAnimation / playCharacterAnimation / applyMotionPreset / insertKeyframe.
- Sandbox blocks fetch, XMLHttpRequest, WebSocket, storage, import/export, document.body.
- The JS Worker DSL has no sculpt brushes. Use structured Agent/MCP tools sculpt.* and paint.* only when offered for this turn.

=== OUTPUT FORMAT ===
- NEVER include '<think>' tags.
- For any 3D creation/modification/clear request, reply with a concise Vietnamese/English summary AND ONE complete runnable \`\`\`javascript ... \`\`\` block (NEVER reply claiming "Đã thêm/xoá" without code or a JSON tool call).`;
  }

  _buildOpenAIMessages(userPrompt, images = [], options = null) {
    const historyScope = options?.historyScope === 'local' ? 'local' : 'cloud';
    if (historyScope === 'local') {
      return buildOpenAIMessageList({
        systemPrompt: this._buildReadOnlyTextPrompt(userPrompt),
        committedTurns: this.conversationContext.turns,
        userPrompt,
        images: [],
        historyScope: 'local',
      });
    }
    return buildOpenAIMessageList({
      systemPrompt: this._getSystemPrompt({ userPrompt, images }),
      committedTurns: this.conversationContext.turns,
      userPrompt,
      images,
      historyScope: 'cloud',
    });
  }

  _modelForProvider(provider) {
    const p = normalizeClientProvider(provider, this.serverCapabilities);
    if (p === 'gemini') return normalizeClientModel('gemini', this.settings.geminiModel);
    if (p === 'openai') return normalizeClientModel('openai', this.settings.openAiModel);
    if (p === 'anthropic') return normalizeClientModel('anthropic', this.settings.anthropicModel);
    return normalizeClientModel('custom', this.settings.customModel, this._serverCustomModels);
  }

  _getByokScope() {
    const origin = (typeof window !== 'undefined' && window.location?.origin) ? String(window.location.origin) : 'local';
    const cloudClient = (typeof window !== 'undefined' && (window.app?.cloud || window.cloudClient)) || null;
    const signedIn = Boolean(cloudClient?.isSignedIn?.());
    const accountId = (signedIn && cloudClient?.session?.user?.id)
      ? String(cloudClient.session.user.id)
      : 'anon';
    const sessionVersion = typeof cloudClient?.sessionVersion === 'number' ? cloudClient.sessionVersion : 0;
    let apiOrigin = origin;
    if (signedIn && typeof cloudClient?.absoluteUrl === 'function') {
      try {
        const u = new URL(cloudClient.absoluteUrl('/api/cloud/ai/chat'), origin.startsWith('http') ? origin : 'http://localhost');
        apiOrigin = u.origin;
      } catch (_) {}
    }
    return { origin, apiOrigin, accountId, sessionVersion };
  }

  _byokStorageKey(provider) {
    const { origin, apiOrigin, accountId } = this._getByokScope();
    return `wbs_ai_byok_v2:${origin}:${apiOrigin}:${accountId}:${provider}`;
  }

  _getByokKey(provider = null) {
    const p = String(provider || this.settings.provider || '').trim().toLowerCase();
    if (p !== 'gemini' && p !== 'openai' && p !== 'anthropic') return '';
    const scope = this._getByokScope();
    const provVer = this._byokProviderVersions?.[p] || 0;
    const cached = this._byokMemCache?.get(p);
    if (cached) {
      if (
        cached.origin === scope.origin
        && cached.apiOrigin === scope.apiOrigin
        && cached.accountId === scope.accountId
        && cached.sessionVersion === scope.sessionVersion
        && cached.epoch === (this._byokEpoch || 0)
        && cached.provVer === provVer
      ) {
        return cached.key;
      }
      this._byokMemCache.delete(p);
    }
    try {
      if (typeof sessionStorage !== 'undefined') {
        const stored = String(sessionStorage.getItem(this._byokStorageKey(p)) || '').trim();
        if (stored) {
          this._byokMemCache?.set(p, {
            key: stored,
            origin: scope.origin,
            apiOrigin: scope.apiOrigin,
            accountId: scope.accountId,
            sessionVersion: scope.sessionVersion,
            epoch: this._byokEpoch || 0,
            provVer,
          });
          return stored;
        }
      }
    } catch (_) {}
    return '';
  }

  _setByokKey(provider, value) {
    const p = String(provider || '').trim().toLowerCase();
    if (p !== 'gemini' && p !== 'openai' && p !== 'anthropic') return;
    const clean = String(value || '').trim();
    const scope = this._getByokScope();
    if (!this._byokMemCache) this._byokMemCache = new Map();
    if (!this._byokProviderVersions) this._byokProviderVersions = { gemini: 0, openai: 0, anthropic: 0 };
    this._byokProviderVersions[p] = (this._byokProviderVersions[p] || 0) + 1;
    const provVer = this._byokProviderVersions[p];
    const activeTurn = this._turnController?.getActiveTurn?.() || null;
    const activePlan = activeTurn?.getTurnPlan?.() || this._activeTurnPlan;
    if (activePlan?.authMode === 'byok' && activePlan.provider === p) {
      activePlan.credentialRef?.revoke?.();
      try { (activeTurn?.abortController || this._activeAbortController)?.abort(); } catch (_) {}
    }
    this.liveVoiceCoordinator?.handleCredentialChange?.(p);
    if (clean) {
      this._byokMemCache.set(p, {
        key: clean,
        origin: scope.origin,
        apiOrigin: scope.apiOrigin,
        accountId: scope.accountId,
        sessionVersion: scope.sessionVersion,
        epoch: this._byokEpoch || 0,
        provVer,
      });
    } else {
      this._byokMemCache.delete(p);
    }
    try {
      if (typeof sessionStorage !== 'undefined') {
        const keyName = this._byokStorageKey(p);
        if (clean) sessionStorage.setItem(keyName, clean);
        else sessionStorage.removeItem(keyName);
      }
    } catch (_) {}
  }

  invalidateByokSession() {
    this._byokEpoch = (this._byokEpoch || 0) + 1;
    if (!this._byokProviderVersions) this._byokProviderVersions = { gemini: 0, openai: 0, anthropic: 0 };
    this._byokProviderVersions.gemini = (this._byokProviderVersions.gemini || 0) + 1;
    this._byokProviderVersions.openai = (this._byokProviderVersions.openai || 0) + 1;
    this._byokProviderVersions.anthropic = (this._byokProviderVersions.anthropic || 0) + 1;
    this._byokMemCache?.clear?.();
    this._lastHeroImages = [];
    this._lastHeroPrompt = '';
    this._lastHeroSceneEpoch = null;
    try {
      if (typeof sessionStorage !== 'undefined') {
        const toRemove = [];
        for (let i = 0; i < sessionStorage.length; i += 1) {
          const k = sessionStorage.key(i);
          if (k && (k === 'wbs_ai_byok_key' || k.startsWith('wbs_ai_byok_'))) toRemove.push(k);
        }
        toRemove.forEach((k) => sessionStorage.removeItem(k));
      }
    } catch (_) {}
    try {
      const inp = this.panel?.querySelector?.('#settings-byok-key');
      if (inp) inp.value = '';
    } catch (_) {}
    const activeTurn = this._turnController?.getActiveTurn?.() || null;
    const activePlan = activeTurn?.getTurnPlan?.() || this._activeTurnPlan;
    activePlan?.credentialRef?.revoke?.();
    if (activePlan?.authMode === 'byok') {
      try { (activeTurn?.abortController || this._activeAbortController)?.abort(); } catch (_) {}
    }
    this._cancelActiveSelfCorrection();
    this.liveVoiceCoordinator?.handleCredentialChange?.('gemini');
  }

  _createLocalTurnPlan(routeDecision) {
    return {
      provider: 'local_companion',
      model: routeDecision.model,
      authMode: 'local',
      routeMode: routeDecision.mode,
      routeScope: 'local',
      routeDecision,
      useCloudRoute: false,
      apiPath: null,
      expectedAccountId: 'local',
      expectedSessionVersion: 0,
      trustedUrl: null,
      credentialRef: null,
      allowAutoFailover: false,
      failoverUsed: false,
      failoverTarget: null,
      execPolicy: resolveCopilotExecutionPolicy(this, { readOnly: true, autoRunCode: false }),
      visualCritiqueEnabled: false,
      streamStarted: false,
      toolDispatched: false,
    };
  }

  _createTurnExecutionPlan(images = [], explicitProvider = null, { routeDecision = null } = {}) {
    if (this.isLocalOnlyMode() || routeDecision?.mode === AI_ROUTING_MODES.LOCAL_ONLY) {
      throw Object.assign(
        new Error('Đang bật chế độ Local Only — đã chặn tạo lượt gọi Cloud của Studio.'),
        { code: 'E_LOCAL_ONLY_BLOCKED', category: 'policy', retryableSafe: false },
      );
    }
    const provider = normalizeClientProvider(explicitProvider || this.settings.provider, this.serverCapabilities);
    const model = this._modelForProvider(provider);
    if (Array.isArray(images) && images.length > 0 && !modelSupportsVision(provider, model, this._serverCustomModels)) {
      throw Object.assign(
        new Error(`Model "${model}" không hỗ trợ đầu vào hình ảnh. Hãy chọn model hỗ trợ Vision.`),
        { code: 'E_CAPABILITY_UNSUPPORTED', category: 'validation', retryableSafe: false },
      );
    }
    const cloudClient = (typeof window !== 'undefined' && (window.app?.cloud || window.cloudClient)) || null;
    const useCloudRoute = Boolean(cloudClient?.isSignedIn?.());
    const apiPath = useCloudRoute ? '/api/cloud/ai/chat' : '/api/ai/chat';
    const trustedUrl = resolveTrustedAiApiUrl({
      path: apiPath,
      cloudClient: useCloudRoute ? cloudClient : null,
      location: typeof window !== 'undefined' ? window.location : null,
    });
    const byokAllowed = provider === 'gemini' || provider === 'openai' || provider === 'anthropic';
    const hasByok = byokAllowed && Boolean(this._getByokKey(provider));
    const authMode = hasByok ? 'byok' : 'managed';
    const scope = this._getByokScope();
    const epoch = this._byokEpoch || 0;
    const provVer = this._byokProviderVersions?.[provider] || 0;
    let revoked = false;
    const credentialRef = hasByok
      ? {
          epoch,
          provVer,
          origin: scope.origin,
          apiOrigin: scope.apiOrigin,
          accountId: scope.accountId,
          sessionVersion: scope.sessionVersion,
          provider,
          revoke: () => { revoked = true; },
          readKey: () => {
            if (revoked) return null;
            if ((this._byokEpoch || 0) !== epoch || (this._byokProviderVersions?.[provider] || 0) !== provVer) {
              revoked = true;
              return null;
            }
            const cur = this._getByokScope();
            if (
              cur.origin !== scope.origin
              || cur.apiOrigin !== scope.apiOrigin
              || cur.accountId !== scope.accountId
              || cur.sessionVersion !== scope.sessionVersion
            ) {
              revoked = true;
              return null;
            }
            const k = this._getByokKey(provider) || null;
            if (!k) revoked = true;
            return k;
          },
          toJSON: () => '[RevocableCredentialRef]',
        }
      : null;

    const allowAutoFailover = authMode === 'managed' && this.settings.allowAutoFailover === true;
    const altProvider = provider === 'gemini' ? 'openai' : (provider === 'openai' ? 'gemini' : null);
    const failoverTarget = allowAutoFailover && altProvider
      ? { provider: altProvider, model: this._modelForProvider(altProvider) }
      : null;

    const execPolicy = resolveCopilotExecutionPolicy(this);

    return {
      provider,
      model,
      authMode,
      routeMode: routeDecision?.mode || this.getAiRoutingMode(),
      routeScope: 'cloud',
      routeDecision: routeDecision || null,
      useCloudRoute,
      apiPath,
      expectedAccountId: scope.accountId,
      expectedSessionVersion: scope.sessionVersion,
      trustedUrl,
      credentialRef,
      allowAutoFailover,
      failoverUsed: false,
      failoverTarget,
      execPolicy,
      visualCritiqueEnabled: this.settings.visualCritique !== false,
      streamStarted: false,
      toolDispatched: false,
    };
  }

  /**
   * All cloud models go through the server proxy. Signed-in Cloud users use
   * /api/cloud/ai/chat (supporting credit metering + optional BYOK), while
   * local dev falls back to /api/ai/chat.
   */
  async _callProxyAPI(provider, userPrompt, images = [], streamHooks = null, callOpts = null) {
    if (this.isLocalOnlyMode() || callOpts?.turnPlan?.routeMode === 'local_only' || callOpts?.turnPlan?.routeScope === 'local') {
      throw Object.assign(
        new Error('Đang bật chế độ Local Only — đã chặn yêu cầu Proxy tới Cloud của Studio.'),
        { code: 'E_LOCAL_ONLY_BLOCKED', category: 'policy', retryableSafe: false },
      );
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const turnPlan = callOpts?.turnPlan || this._activeTurnPlan || this._createTurnExecutionPlan(images, provider);
    const callTurn = callOpts?.turn || turnPlan?.turn || null;
    const parentSignal = callOpts?.signal || callTurn?.signal || turnPlan?.signal || this._activeAbortController?.signal || null;
    if (parentSignal?.aborted && controller) controller.abort();
    const onParentAbort = () => controller?.abort();
    parentSignal?.addEventListener?.('abort', onParentAbort, { once: true });
    const timer = controller ? setTimeout(() => controller.abort(), 150000) : null;
    const effectiveProvider = turnPlan.provider;
    const usedModel = turnPlan.model;
    const authMode = turnPlan.authMode;
    const cloudClient = (typeof window !== 'undefined' && (window.app?.cloud || window.cloudClient)) || null;
    let activeSecrets = [];
    let url = turnPlan.trustedUrl;
    try {
      const messages = this._buildOpenAIMessages(userPrompt, images);
      const imgCheck = validateChatMessageImages(messages, { requireSignature: true });
      if (!imgCheck.ok) {
        throw Object.assign(new Error(imgCheck.message), {
          code: imgCheck.code,
          status: imgCheck.status,
          category: 'validation',
          retryableSafe: false,
        });
      }
      const bodyJson = JSON.stringify({
        provider: effectiveProvider,
        model: usedModel,
        authMode,
        messages,
        temperature: 0.35,
        max_tokens: 12288,
        stream: true,
      });
      const bodyCheck = validateSerializedChatBody(bodyJson);
      if (!bodyCheck.ok) {
        throw Object.assign(new Error(bodyCheck.message), {
          code: bodyCheck.code,
          status: bodyCheck.status,
          category: 'validation',
          retryableSafe: false,
        });
      }
      const executed = await executeAuthorizedAiFetch({
        turnPlan,
        copilot: this,
        cloudClient,
        location: typeof window !== 'undefined' ? window.location : null,
        signal: controller ? controller.signal : parentSignal,
        acceptHeader: 'text/event-stream, application/json',
        body: bodyJson,
      });
      url = executed.url;
      activeSecrets = executed.activeSecrets;
      const resp = executed.resp;
      if (parentSignal?.aborted || (callTurn && !callTurn.isActive())) {
        try { resp?.body?.cancel?.().catch?.(() => {}); } catch (_) {}
        const abortErr = new Error('Đã dừng yêu cầu AI theo thao tác của bạn.');
        abortErr.name = 'AbortError';
        abortErr.code = 'E_ABORTED';
        throw abortErr;
      }

      if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
        throw Object.assign(
          new Error('Đích máy chủ AI trả về chuyển hướng không được phép.'),
          { code: 'E_UPSTREAM_REDIRECT', status: resp.status, category: 'upstream_redirect', retryableSafe: false },
        );
      }

      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        const errObj = err?.error && typeof err.error === 'object' ? err.error : {};
        const rawMsg = errObj.message || (typeof err?.error === 'string' ? err.error : '') || `Dịch vụ AI tạm gián đoạn (HTTP ${resp.status}).`;
        const hint = errObj.hint ? ` ${errObj.hint}` : '';
        const cleanMsg = redactSecrets(`${rawMsg}${hint}`, activeSecrets);
        const meta = parseClientErrorMetadata(resp.status, errObj);
        throw Object.assign(new Error(cleanMsg), meta);
      }

      const respCtype = String(resp.headers?.get?.('content-type') || '').toLowerCase();
      if (respCtype.includes('text/event-stream')) {
        if (!resp.body) {
          throw Object.assign(new Error('Phản hồi AI không có luồng dữ liệu.'), {
            code: 'E_STREAM_INCOMPLETE', category: 'upstream_stream_error', retryableSafe: false,
          });
        }
        const byteTrackingBody = typeof TransformStream === 'function' && typeof resp.body.pipeThrough === 'function'
          ? resp.body.pipeThrough(new TransformStream({
              transform(chunk, ctrl) {
                if (chunk && chunk.byteLength > 0) turnPlan.streamStarted = true;
                ctrl.enqueue(chunk);
              },
            }))
          : resp.body;
        const lockedProtocol = effectiveProvider === 'anthropic' ? 'anthropic' : 'openai';
        const streamed = await parseOpenAiSseStream(byteTrackingBody, {
          signal: controller ? controller.signal : parentSignal || undefined,
          protocol: lockedProtocol,
          onTextDelta: (delta) => {
            if (delta) turnPlan.streamStarted = true;
            streamHooks?.onTextDelta?.(delta);
          },
          onThinkingState: streamHooks?.onThinkingState,
          onCodeProgress: streamHooks?.onCodeProgress,
          onModel: streamHooks?.onModel,
        }).catch((err) => {
          if (err?.name === 'AbortError' || err?.category === 'upstream_stream_error') throw err;
          throw Object.assign(new Error('Luồng dữ liệu AI bị gián đoạn.'), {
            code: 'E_SSE_INTERRUPTED', category: 'upstream_stream_error', retryableSafe: false,
          });
        });
        if (streamed?.completed !== true) {
          const isTruncated = Boolean(streamed?.finishReason && streamed.finishReason !== 'stop');
          throw Object.assign(
            new Error(isTruncated
              ? `Phản hồi AI bị cắt giữa chừng (${streamed.finishReason}). Hãy thử lại.`
              : 'Phản hồi AI bị ngắt trước khi hoàn tất. Hãy thử lại.'),
            {
              code: isTruncated ? 'E_STREAM_TRUNCATED' : 'E_STREAM_INCOMPLETE',
              category: 'upstream_stream_error',
              retryableSafe: false,
              finishReason: streamed?.finishReason || null,
              completionReason: streamed?.completionReason || 'eof_missing_completion',
            },
          );
        }
        const rawText = String(streamed?.rawText || '');
        if (!rawText.trim()) {
          throw Object.assign(
            new Error('Model AI trả về nội dung rỗng. Hãy thử lại hoặc chọn model khác.'),
            { code: 'E_EMPTY_RESPONSE', retryableSafe: false },
          );
        }
        return {
          ...this._parseLLMResponse(rawText),
          _usedModel: streamed?.model || usedModel,
          _usedProvider: effectiveProvider,
          _streamed: true,
        };
      }

      const data = await resp.json();
      const validated = validateNonStreamJsonResponse(data);
      return {
        ...this._parseLLMResponse(validated.text),
        _usedModel: validated.model || usedModel,
        _usedProvider: effectiveProvider,
      };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        const userAborted = parentSignal ? parentSignal.aborted : Boolean(callTurn ? !callTurn.isActive() : this._userAborted);
        if (userAborted) {
          throw Object.assign(new Error('Đã dừng yêu cầu AI theo thao tác của bạn.'), { code: 'E_ABORTED', retryableSafe: false });
        }
        throw Object.assign(new Error('AI không phản hồi sau 60 giây. Hãy thử lại hoặc chọn model khác.'), { code: 'E_TIMEOUT', retryableSafe: false });
      }
      if (err && (err.name === 'TypeError' || /failed to fetch|networkerror|load failed/i.test(String(err.message || '')))) {
        throw Object.assign(
          new Error(`Không kết nối được backend AI (${url}). Hãy kiểm tra server đang chạy và tải lại trang.`),
          { code: 'E_NETWORK', retryableSafe: false },
        );
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      parentSignal?.removeEventListener?.('abort', onParentAbort);
    }
  }

  _callGeminiAPI(userPrompt, images = [], streamHooks = null) {
    return this._callProxyAPI('gemini', userPrompt, images, streamHooks);
  }

  _callOpenAIAPI(userPrompt, images = [], streamHooks = null) {
    return this._callProxyAPI('openai', userPrompt, images, streamHooks);
  }

  _extractExplanationAndCode(rawText) {
    return this._parseLLMResponse(rawText);
  }

  _parseLLMResponse(rawText) {
    const cleaned = stripThinkingTags(rawText);
    const codeMatch = cleaned.match(/```(?:javascript|js)?([\s\S]*?)```/i);
    let code = null;
    let explanation = cleaned;

    if (codeMatch) {
      code = codeMatch[1].trim();
      explanation = cleaned.replace(codeMatch[0], '').trim();
    }

    return { explanation, code };
  }
}

if (typeof window !== 'undefined') {
  window.AICopilot = AICopilot;
}

export default AICopilot;

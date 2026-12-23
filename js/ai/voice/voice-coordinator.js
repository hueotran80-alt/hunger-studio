/**
 * Track 4.8A/4.8B Live Voice Coordinator.
 * Unifies explicit gesture start, PTT/Text/Live mutual exclusion, BYOK credential-race protection,
 * FIFO serialized tool execution across batches, Draft->Preview->Approval->Execute->Verify->Undo
 * lifecycle, trusted WeakMap approval authority, strict spoken confirmation evidence, and cleanup.
 */
import { createTurnEpochController } from '../turn-epoch-controller.js';
import { resolveCopilotExecutionPolicy } from '../execution-policy.js';
import { redactSecrets } from '../provider-config.js';
import { VoiceAudioPipeline } from './audio-io.js';
import { GeminiLiveClient } from './gemini-live.js';
import { buildVoiceSceneContext, createVoiceToolDispatcher } from './voice-tool-dispatcher.js';
import { VoicePlanController } from './voice-plan-controller.js';
import { VoicePlanManager, DEFAULT_DESTRUCTIVE_TTL_MS } from './voice-plan-manager.js';
import { VoicePreviewManager } from './voice-preview.js';
import { VoiceTurnHistory } from './voice-turn-history.js';
import { buildLiveSystemInstruction, sanitizeVoiceTranscript, mintGeminiRealtimeToken } from './voice-session-helpers.js';
import { canCoordinatorShareImage, executeOneShotVoiceShare, supportsImageShare } from './voice-image-share.js';
import { runVoiceReadOnlyVerification } from './voice-verification.js';

export { buildLiveSystemInstruction, sanitizeVoiceTranscript };
const DEFAULT_INACTIVITY_SLEEP_MS = 105_000;

export class LiveVoiceCoordinator extends VoicePlanController {
  constructor(options = {}) {
    super(options);
    this._copilot = options.copilot || null; this._pttCoordinator = options.pttCoordinator || null;
    this._commandRegistry = options.commandRegistry || null; this._agent = options.agent || null;
    this._fetch = options.fetchImpl || ((url, init) => globalThis.fetch(url, init));
    this._audioFactory = options.audioFactory || ((opts) => new VoiceAudioPipeline(opts));
    this._clientFactory = options.clientFactory || ((opts) => new GeminiLiveClient(opts));
    this._dispatcherFactory = options.dispatcherFactory || ((opts) => createVoiceToolDispatcher(opts));
    this._preview = options.previewManager || new VoicePreviewManager();
    this._history = options.turnHistory || new VoiceTurnHistory();
    this._planManager = options.planManager || new VoicePlanManager({ nowFn: options.nowFn, onDriftDetected: (drift) => this._handleExternalDrift(drift), onExpired: (plan) => this._handlePlanExpired(plan) });
    this._sceneContextFn = options.sceneContextFn || (() => buildVoiceSceneContext({ studio: this._copilot?.studio, sceneManager: this._getSceneManager(), engine: this._getEngine(), agent: this._getAgent() }));
    this._onTranscriptEntry = typeof options.onTranscriptEntry === 'function' ? options.onTranscriptEntry : null;
    this._onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
    this._inactivityMs = Number.isFinite(options.inactivityMs) ? Math.max(200, options.inactivityMs) : DEFAULT_INACTIVITY_SLEEP_MS;
    this._planTtlMs = Number.isFinite(options.planTtlMs) ? options.planTtlMs : null;
    this._destructiveTtlMs = Number.isFinite(options.destructiveTtlMs) ? options.destructiveTtlMs : DEFAULT_DESTRUCTIVE_TTL_MS;
    this._turnCtrl = createTurnEpochController();
    this._sessionSeq = 0; this._activeSessionId = 0; this._phase = 'idle'; this._muted = false; this._rms = 0;
    this._actionMode = 'readonly';
    this._activeActionLabel = '';
    this._error = null; this._interimUserTranscript = ''; this._lastUserTranscript = ''; this._lastAssistantTranscript = '';
    this._assistantAccum = ''; this._activePlaybackEpoch = 0;
    this._suppressAudioUntilTurnBoundary = false; this._lastSentSceneContext = '';
    this._audio = null; this._client = null; this._dispatcher = null; this._mintAbort = null;
    this._credRef = null; this._activeSecrets = []; this._inactivityTimer = null;
    this._batches = new Set(); this._opQueue = Promise.resolve(); this._execPauseState = null;
    this._listeners = new Set(); this._starting = false;
    this._connectedModel = ''; this._shareGen = 0; this._lastImageSharedAt = 0; this._sharingImageInFlight = false; this._lastSharedImageSummary = '';
    this._lastVerification = null;
    this._disposed = false;
    this._stats = { pcmFramesSent: 0, pcmChunksPlayed: 0, toolCallsHandled: 0, bargeIns: 0, turnsCompleted: 0, plansExecuted: 0, imagesShared: 0 };
  }

  get phase() { return this._phase; }
  get actionMode() { return this._actionMode; }
  get isActive() { return this._phase !== 'idle' && this._phase !== 'error'; }
  get isStarting() { return this._starting; }
  get stats() { return { ...this._stats }; }
  get planManager() { return this._planManager; }
  get previewManager() { return this._preview; }
  get turnHistory() { return this._history; }

  _getRegistry() { return this._commandRegistry || this._copilot?.commandRegistry || (typeof window !== 'undefined' ? (window.app?.commandRegistry || window.commandRegistry) : null); }
  _getAgent() { return this._agent || (typeof window !== 'undefined' ? window.agent : null); }
  _getSceneManager() { return this._getRegistry()?.sceneManager || this._getAgent()?._tx?.ctx?.sceneManager || (typeof window !== 'undefined' ? window.sceneManager : null); }
  _getEngine() { return this._copilot?.studio?.engine || (typeof window !== 'undefined' ? (window.engine || window.app?.engine) : null); }
  _credentialCurrent() {
    try { return !!this._activeSecrets[0] && this._credRef?.readKey() === this._activeSecrets[0]; }
    catch { return false; }
  }

  _actionsAllowed() { return !resolveCopilotExecutionPolicy(this._copilot).readOnly; }

  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  getSnapshot() {
    if (this._lastVerification && !this._verificationCurrent()) this._clearVerification();
    const p = this._planManager.activePlan;
    const pendingDestStep = p && p.pendingDestructiveStepIndex != null
      ? p.steps.find((s) => s.stepIndex === p.pendingDestructiveStepIndex) || null
      : null;
    return {
      phase: this._phase, active: this.isActive, sessionId: this._activeSessionId, muted: this._muted, rms: this._rms,
      actionMode: this._actionMode, actionsAllowed: this._actionsAllowed(), activeActionLabel: this._activeActionLabel,
      lang: this._copilot?.settings?.voiceLang || 'vi-VN', model: this._connectedModel || this._copilot?.settings?.voiceLiveModel || 'gemini-4-live',
      connectedModel: this._connectedModel || '',
      shareGeneration: this._shareGen, canShareImage: canCoordinatorShareImage(this), sharingImage: this._sharingImageInFlight, lastSharedImageSummary: this._lastSharedImageSummary,
      voice: this._copilot?.settings?.voiceName || 'Kore', interimUserTranscript: this._interimUserTranscript,
      lastUserTranscript: this._lastUserTranscript, lastAssistantTranscript: this._lastAssistantTranscript,
      canUndoVoice: this._history.canUndo, lastUndoStepCount: this._history.latest?.trace?.committedTxIds?.length || 0,
      plan: p ? {
        challenge: p.challenge, planId: p.planId, revision: p.revision, state: p.state, frozen: p.frozen,
        expiresAt: p.expiresAt, destructiveExpiresAt: p.destructiveExpiresAt, preview: p.previewSummary,
        steps: p.steps.map((s) => ({ stepIndex: s.stepIndex, toolId: s.toolId, summary: s.summary, status: s.status, requiresSeparateDestructive: Boolean(s.risk?.requiresSeparateDestructive), requiresUiOnly: Boolean(s.risk?.requiresUiOnly), targetName: s.targetName })),
        pendingDestructiveStep: pendingDestStep ? { stepIndex: pendingDestStep.stepIndex, toolId: pendingDestStep.toolId, summary: pendingDestStep.summary, targetName: pendingDestStep.targetName, requiresUiOnly: Boolean(p.uiOnly) } : null,
      } : null,
      error: this._error, stats: { ...this._stats },
      verification: this._lastVerification ? { ...this._lastVerification, counts: { ...this._lastVerification.counts } } : null,
    };
  }

  _notify() {
    const snap = this.getSnapshot();
    this._onStateChange?.(snap);
    for (const fn of [...this._listeners]) { try { fn(snap); } catch (_) {} }
  }

  _setPhase(phase, error = null, actionLabel = '') {
    this._phase = phase; this._error = error; this._activeActionLabel = actionLabel;
    if (phase === 'idle' || phase === 'muted' || phase === 'error') this._rms = 0;
    this._notify();
  }

  _clearInactivityTimer() { if (this._inactivityTimer) { clearTimeout(this._inactivityTimer); this._inactivityTimer = null; } }
  _armInactivityTimer(sessionId) {
    this._clearInactivityTimer();
    if (!this._inactivityMs || this._phase === 'idle' || this._phase === 'error') return;
    this._inactivityTimer = setTimeout(() => {
      if (sessionId !== this._activeSessionId || this._phase === 'idle') return;
      if (!['speaking', 'reconnecting', 'confirming', 'confirming_destructive'].includes(this._phase) && (!this._dispatcher || this._dispatcher.inFlightCount === 0)) {
        this.endSession({ phase: 'error', error: { code: 'E_INACTIVITY', message: 'Đã đóng phiên do không có hoạt động. Bấm thử lại để tiếp tục.' } });
      } else { this._armInactivityTimer(sessionId); }
    }, this._inactivityMs);
    this._inactivityTimer.unref?.();
  }

  _readGeminiByokCredential() {
    if (this._copilot && typeof this._copilot._createTurnExecutionPlan === 'function') {
      const plan = this._copilot._createTurnExecutionPlan([], 'gemini');
      if (plan.authMode !== 'byok' || !plan.credentialRef) {
        return { ok: false, code: 'E_BYOK_KEY_MISSING', message: 'Nhập khóa Gemini trong Cài đặt AI để trò chuyện trực tiếp, hoặc dùng chế độ nhấn để nói.' };
      }
      return { ok: true, credentialRef: plan.credentialRef, model: this._copilot?.settings?.voiceLiveModel || 'gemini-4-live' };
    }
    return { ok: false, code: 'E_BYOK_KEY_MISSING', message: 'Chưa cấu hình Gemini BYOK key.' };
  }

  _ensureTurn(sessionId) {
    const existing = this._turnCtrl.getActiveTurn();
    if (existing && existing.isActive()) return existing;
    if (existing) { const prev = this._turnCtrl.detachActive(); prev?.finalizeCancel(); }
    const turn = this._turnCtrl.beginTurn();
    if (turn) {
      turn.attachRuntime({
        stop: () => {
          if (sessionId !== this._activeSessionId) return;
          this._dispatcher?.cancelAll?.();
          this._assistantAccum = ''; this._interimUserTranscript = '';
        },
      });
    }
    return turn;
  }

  _detachAndCancelTurn() { const prev = this._turnCtrl.detachActive(); prev?.finalizeCancel(); }
  _isCurrentSession(sessionId) { return !this._disposed && sessionId === this._activeSessionId && this._activeSessionId > 0; }
  _enqueueOp(sessionId, fn) {
    const op = this._opQueue.then(() => (this._isCurrentSession(sessionId) ? fn() : null));
    this._opQueue = op.catch(() => {});
    return op;
  }

  async _mintEphemeralToken({ sessionId, credentialRef, model, lang, voice, signal }) {
    const { tokenResp, secrets } = await mintGeminiRealtimeToken({
      fetchImpl: this._fetch, credentialRef, model, lang, voice, signal, isStillCurrent: () => this._isCurrentSession(sessionId),
    });
    if (this._isCurrentSession(sessionId)) this._activeSecrets = [...secrets, tokenResp.ephemeralToken];
    return tokenResp;
  }

  async setActionMode(nextMode) {
    const desired = nextMode === 'actions' ? 'actions' : 'readonly';
    if (desired === 'actions' && !this._actionsAllowed()) {
      return { ok: false, code: 'E_PERMISSION', message: 'Hãy bật autoRunCode trong Cài đặt AI trước khi mở chế độ Hành động.' };
    }
    if (desired === this._actionMode) return { ok: true, actionMode: this._actionMode };
    this._abortActivePlan('CANCELLED', false);
    this._actionMode = desired;
    this._dispatcher?.setMode?.(desired);
    this._notify();
    if (this.isActive) {
      this.endSession({ phase: 'idle', preserveMode: true });
      return this.startSession({ actionMode: desired });
    }
    return { ok: true, actionMode: this._actionMode };
  }

  async startSession({ actionMode = null } = {}) {
    if (this._disposed) return { ok: false, code: 'E_DISPOSED' };
    if (this._copilot?.isLocalOnlyMode?.()) {
      const msg = 'Đang bật chế độ Local Only — Live Voice dùng Cloud Gemini đã bị tạm khóa.';
      this._setPhase('error', { code: 'E_LOCAL_ONLY_BLOCKED', message: msg });
      return { ok: false, code: 'E_LOCAL_ONLY_BLOCKED', message: msg };
    }
    if (this._copilot?.isGenerating || this._copilot?._turnController?.getActiveTurn?.()?.isActive() || this._starting || this.isActive) {
      return { ok: false, code: 'E_BUSY', alreadyActive: true };
    }
    this._pttCoordinator?.stopPtt?.();
    if (actionMode === 'actions' && this._actionsAllowed()) this._actionMode = 'actions';
    else this._actionMode = 'readonly';

    let cred;
    try { cred = this._readGeminiByokCredential(); }
    catch { cred = { ok: false, code: 'E_BYOK_SCOPE', message: 'Kiểm tra cấu hình kết nối và khóa Gemini.' }; }
    if (!cred.ok) { this._setPhase('error', { code: cred.code, message: cred.message }); return { ok: false, code: cred.code, message: cred.message }; }

    const sessionId = ++this._sessionSeq;
    this._activeSessionId = sessionId; this._starting = true; this._muted = false;
    this._assistantAccum = ''; this._interimUserTranscript = ''; this._lastUserTranscript = ''; this._lastAssistantTranscript = '';
    this._credRef = cred.credentialRef; this._execPauseState = null; this._opQueue = Promise.resolve();
    const lang = this._copilot?.settings?.voiceLang || 'vi-VN';
    const voice = this._copilot?.settings?.voiceName || 'Kore';
    const model = cred.model;
    this._setPhase('connecting');
    const mintAbort = new AbortController(); this._mintAbort = mintAbort;
    const isCancelled = () => !this._isCurrentSession(sessionId);

    try {
      const mint = () => this._mintEphemeralToken({ sessionId, credentialRef: cred.credentialRef, model, lang, voice, signal: mintAbort.signal });
      const requestedAt = Date.now();
      let tokenResp = await mint();
      if (isCancelled()) return { ok: false, aborted: true, code: 'E_ABORTED' };

      const dispatcher = this._dispatcherFactory({
        copilot: this._copilot,
        commandRegistry: this._getRegistry(),
        agent: this._getAgent(),
        mode: this._actionMode,
        planManager: this._planManager,
        getSecrets: () => this._activeSecrets,
        getUndoSummary: () => this._history.buildUndoSummary(),
        onPlanStaged: (staged) => this._onPlanStaged(sessionId, staged),
      });
      this._dispatcher = dispatcher;

      const audio = this._audioFactory({
        inputSampleRate: tokenResp.audioInputRateHz || 16000,
        outputSampleRate: tokenResp.audioOutputRateHz || 24000,
        onPcmFrame: (frame) => {
          if (!this._isCurrentSession(sessionId) || this._muted) return;
          if (this._client?.sendAudioChunk(frame.pcm, frame.sampleRate)) {
            this._stats.pcmFramesSent += 1;
            if (frame.rms > 0.008) {
              this._armInactivityTimer(sessionId);
            }
          }
        },
        onRms: (rms) => {
          if (!this._isCurrentSession(sessionId)) return;
          this._rms = this._muted ? 0 : rms;
          const now = performance.now();
          if (now - (this._meterUpdate || 0) < 80) return;
          this._meterUpdate = now;
          this._notify();
        },
        onPlaybackState: ({ playing }) => {
          if (!this._isCurrentSession(sessionId)) return;
          const pState = this._planManager.state;
          if (playing) {
            this._setPhase('speaking');
          } else if (this._phase === 'speaking') {
            if (pState === 'AWAITING_DESTRUCTIVE_APPROVAL') this._setPhase('confirming_destructive');
            else if (pState === 'AWAITING_APPROVAL') this._setPhase('confirming');
            else this._setPhase(this._muted ? 'muted' : 'listening');
          }
        },
        onDeviceEnded: () => {
          if (!this._isCurrentSession(sessionId)) return;
          this.endSession({ phase: 'error', error: { code: 'E_MIC_ENDED', message: 'Micro đã bị ngắt kết nối hoặc thu hồi quyền. Hãy kiểm tra thiết bị rồi bật lại.' } });
        },
      });
      this._audio = audio;
      const audioRes = await audio.start({ isCancelled });
      if (isCancelled()) { audio.dispose(); return { ok: false, aborted: true, code: 'E_ABORTED' }; }
      if (!audioRes?.ok) {
        this.endSession({ phase: 'error', error: { code: audioRes?.code || 'E_AUDIO_INIT', message: audioRes?.message || 'Không thể mở micro.' } });
        return { ok: false, code: audioRes?.code || 'E_AUDIO_INIT', message: audioRes?.message };
      }
      if (Date.now() - requestedAt >= 50000) tokenResp = await mint();
      if (isCancelled()) return { ok: false, aborted: true, code: 'E_ABORTED' };
      if (cred.credentialRef.readKey() !== this._activeSecrets[0]) {
        throw Object.assign(new Error('Khóa Gemini đã thay đổi.'), { code: 'E_BYOK_REVOKED' });
      }
      const sceneContext = redactSecrets(this._sceneContextFn(), this._activeSecrets);
      const systemInstruction = buildLiveSystemInstruction({ lang, sceneContext, mode: this._actionMode });
      const client = this._clientFactory({
        handlers: {
          onReady: () => {
            if (!this._isCurrentSession(sessionId)) return;
            this._activePlaybackEpoch = audio.playbackQueue?.epoch || 0;
            this._suppressAudioUntilTurnBoundary = false;
            this._lastSentSceneContext = sceneContext;
            this._setPhase(this._muted ? 'muted' : 'listening');
            this._armInactivityTimer(sessionId);
          },
          onReconnecting: () => {
            if (!this._isCurrentSession(sessionId)) return;
            this.stopTurn();
            this._setPhase('reconnecting');
          },
          onInputTranscript: ({ text, isFinal, finished, hasExplicitFinished }) => {
            if (!this._isCurrentSession(sessionId)) return;
            const clean = sanitizeVoiceTranscript(text, this._activeSecrets);
            if (!isFinal) {
              this._interimUserTranscript = clean;
              this._notify();
              return;
            }
            this._interimUserTranscript = '';
            if (clean) {
              this._lastUserTranscript = clean;
              this._onTranscriptEntry?.({ role: 'user', text: clean });
              this._handleUserTranscriptConfirmation(sessionId, { text, finished: hasExplicitFinished ? finished === true : false });
            }
            this._syncSceneContextIfChanged(sessionId);
            this._notify();
          },
          onOutputTranscript: ({ text }) => {
            if (!this._isCurrentSession(sessionId) || this._suppressAudioUntilTurnBoundary) return;
            const clean = sanitizeVoiceTranscript(text, this._activeSecrets);
            if (!clean) return;
            this._ensureTurn(sessionId);
            this._freezeDraftPlanIfReady(sessionId);
            this._assistantAccum = sanitizeVoiceTranscript(`${this._assistantAccum} ${clean}`, this._activeSecrets);
            this._lastAssistantTranscript = this._assistantAccum;
            this._notify();
          },
          onAudioChunk: ({ pcm, sampleRate }) => {
            if (!this._isCurrentSession(sessionId) || this._suppressAudioUntilTurnBoundary) return;
            const turn = this._ensureTurn(sessionId);
            if (!turn?.isActive()) return;
            this._freezeDraftPlanIfReady(sessionId);
            const res = audio.enqueueOutputPcm16(pcm, { epoch: this._activePlaybackEpoch, sampleRate });
            if (res?.accepted) this._stats.pcmChunksPlayed += 1;
            else if (res?.reason === 'start_failed') {
              this.endSession({ phase: 'error', error: { code: 'E_PLAYBACK', message: 'Không phát được âm thanh. Kiểm tra thiết bị rồi thử lại.' } });
            }
          },
          onInterrupted: () => {
            if (!this._isCurrentSession(sessionId)) return;
            this._stats.bargeIns += 1;
            this._suppressAudioUntilTurnBoundary = false;
            const flushed = audio.flushPlayback();
            this._activePlaybackEpoch = flushed.epoch;
            const pState = this._planManager.state;
            if (['AWAITING_APPROVAL', 'AWAITING_DESTRUCTIVE_APPROVAL'].includes(pState)) {
              // Barge-in while AI is asking confirmation: keep plan armed for user's answer!
              this._assistantAccum = '';
              this._setPhase(pState === 'AWAITING_DESTRUCTIVE_APPROVAL' ? 'confirming_destructive' : 'confirming');
              return;
            }
            this._detachAndCancelTurn();
            this._assistantAccum = '';
            this._setPhase(this._muted ? 'muted' : 'listening');
          },
          onToolCall: ({ functionCalls }) => {
            if (!this._isCurrentSession(sessionId) || this._suppressAudioUntilTurnBoundary) return;
            const batch = new Set(functionCalls.map((call) => String(call?.id || '').trim()));
            this._batches.add(batch);
            this._enqueueOp(sessionId, () => this._handleToolCalls(sessionId, functionCalls, batch)).catch(() => {
              if (this._isCurrentSession(sessionId)) this.endSession({ phase: 'error', error: { code: 'E_TOOL', message: 'Không thể xử lý thao tác cảnh.' } });
            });
          },
          onToolCallCancellation: ({ ids }) => {
            if (!this._isCurrentSession(sessionId)) return;
            for (const batch of this._batches) { for (const id of ids) batch.delete(id.trim()); }
            this._dispatcher?.cancelCallIds?.(ids);
            this._handleToolCallCancellation(sessionId, ids);
          },
          onTurnComplete: ({ interactionStatus } = {}) => {
            if (!this._isCurrentSession(sessionId) || interactionStatus === 'IN_PROGRESS') return;
            const finish = () => this._finishToolTurn(sessionId, audio);
            if (this._batches.size) this._enqueueOp(sessionId, finish);
            else finish();
          },
          onError: (err) => {
            if (!this._isCurrentSession(sessionId)) return;
            this.endSession({ phase: 'error', error: { code: err.code, message: redactSecrets(err.message, this._activeSecrets) } });
          },
          onClose: ({ byUser, reason, code }) => {
            if (!this._isCurrentSession(sessionId) || byUser) return;
            const msg = reason ? redactSecrets(reason, this._activeSecrets) : `Kết nối Gemini Live đã đóng (mã ${code}).`;
            this.endSession({ phase: 'error', error: { code: `E_WS_${code || 1006}`, message: msg } });
          },
        },
      });
      this._client = client;
      this._connectedModel = tokenResp.model || model;
      await client.connect({
        wsBaseUrl: tokenResp.wsBaseUrl, ephemeralToken: tokenResp.ephemeralToken, model: tokenResp.model || model,
        voice: tokenResp.voice || voice, systemInstruction, functionDeclarations: dispatcher.getDeclarations(),
        forbiddenSecrets: this._activeSecrets.slice(0, 1), audioOutputRateHz: tokenResp.audioOutputRateHz || 24000, isCancelled,
      });
      if (isCancelled()) { client.close(); audio.dispose(); return { ok: false, aborted: true, code: 'E_ABORTED' }; }
      return { ok: true, sessionId, model: tokenResp.model || model, actionMode: this._actionMode };
    } catch (err) {
      if (isCancelled() || err?.name === 'AbortError' || err?.code === 'E_ABORTED') {
        if (!isCancelled()) this.endSession({ phase: 'idle' });
        return { ok: false, aborted: true, code: 'E_ABORTED' };
      }
      const msg = redactSecrets(err?.message || 'Không thể khởi động Live Voice.', this._activeSecrets);
      this.endSession({ phase: 'error', error: { code: err?.code || 'E_LIVE_START', message: msg } });
      return { ok: false, code: err?.code || 'E_LIVE_START', message: msg };
    } finally {
      if (this._mintAbort === mintAbort) this._mintAbort = null;
      if (!isCancelled()) this._starting = false;
    }
  }

  setMuted(muted) {
    if (!this.isActive) return false;
    this._muted = Boolean(muted);
    this._audio?.setMuted?.(this._muted);
    if (this._muted) this._client?.sendAudioStreamEnd?.();
    if (['listening', 'muted'].includes(this._phase)) this._setPhase(this._muted ? 'muted' : 'listening');
    else this._notify();
    this._armInactivityTimer(this._activeSessionId);
    return this._muted;
  }

  toggleMute() { return this.setMuted(!this._muted); }

  refreshShareCapability() {
    if (supportsImageShare(this)) this._notify();
    else this.cancelImageShare();
  }
  cancelImageShare() {
    this._invalidateImageShare();
    this._notify();
  }
  shareImageOnce(opts) { return executeOneShotVoiceShare({ ...opts, coordinator: this }); }

  /**
   * Local-only read-only scene check triggered by the user (Track 4.10C).
   * Never mutates scene, never captures images, never sends WS context, never changes 1A/2C/3B.
   */
  verifyCurrentSceneReadOnly() {
    if (this._planManager.state === 'EXECUTING') {
      return { ok: false, code: 'E_BUSY', verification: this._lastVerification };
    }
    const verification = this._measureScene();
    this._notify();
    return { ok: true, verification };
  }

  _clearVerification() {
    this._releaseVerification?.();
    this._releaseVerification = null;
    this._verificationCurrent = null;
    this._lastVerification = null;
  }

  _measureScene() {
    this._clearVerification();
    const sm = this._getSceneManager();
    const eng = this._getEngine();
    const ag = this._getAgent();
    const root = sm?.rootContainer || sm?.scene || eng?.scene || null;
    const verification = runVoiceReadOnlyVerification({
      root,
      camera: eng?.camera || null,
      engine: eng,
      idRegistry: ag?._identityLookup || null,
      lang: this._copilot?.settings?.voiceLang || 'vi-VN',
      secrets: this._activeSecrets || [],
    });
    const epoch = sm?._sceneEpoch;
    const revision = sm?.revision;
    const invalidate = () => {
      this._clearVerification();
      this._notify();
    };
    const offScene = sm?.on?.('sceneInvalidated', invalidate);
    const offHistory = sm?.on?.('historyChanged', invalidate);
    this._releaseVerification = () => { offScene?.(); offHistory?.(); };
    this._verificationCurrent = () => sm === this._getSceneManager()
      && sm?._sceneEpoch === epoch && sm?.revision === revision;
    this._lastVerification = verification;
    return verification;
  }

  _syncSceneContextIfChanged(sessionId) {
    if (!this._isCurrentSession(sessionId) || !this._client?.isReady) return false;
    try {
      const next = redactSecrets(String(this._sceneContextFn() || '').trim(), this._activeSecrets);
      if (!next || next === this._lastSentSceneContext) return false;
      const sent = this._client.sendClientContextText(`Updated live scene snapshot:\n${next}`, { turnComplete: false });
      if (sent) this._lastSentSceneContext = next;
      return sent;
    } catch { return false; }
  }

  handleCredentialChange(provider = null) {
    if (!this.isActive && !this._starting && !this._mintAbort) return false;
    if (provider && String(provider).trim().toLowerCase() !== 'gemini') return false;
    this.endSession({ phase: 'error', error: { code: 'E_BYOK_REVOKED', message: 'Khóa Gemini BYOK đã thay đổi hoặc bị xóa. Phiên Live Voice đã đóng để bảo mật.' } });
    return true;
  }

  stopTurn() {
    if (!this.isActive) return false;
    this._invalidateImageShare();
    this._batches.clear();
    this._suppressAudioUntilTurnBoundary ||= Boolean(this._turnCtrl.getActiveTurn());
    const flushed = this._audio?.flushPlayback?.() || { epoch: this._activePlaybackEpoch + 1 };
    this._activePlaybackEpoch = flushed.epoch;
    this._abortActivePlan('CANCELLED', false);
    this._detachAndCancelTurn();
    this._dispatcher?.cancelAll?.();
    this._assistantAccum = ''; this._interimUserTranscript = '';
    this._setPhase(this._muted ? 'muted' : 'listening');
    return true;
  }

  endSession({ phase = 'idle', error = null, preserveMode = false } = {}) {
    this._batches.clear();
    this._keepCommittedPrefix(this._planManager.activePlan);
    this._revokeSession(this._activeSessionId);
    this._planManager.resetSession();
    this._preview.clear();
    this._execPauseState = null;
    if (!preserveMode) this._actionMode = 'readonly';
    this._activeSessionId = 0; this._sessionSeq += 1; this._starting = false;
    this._connectedModel = ''; this._invalidateImageShare(); this._lastImageSharedAt = 0; this._lastSharedImageSummary = '';
    this._clearVerification();
    this._clearInactivityTimer();
    if (this._mintAbort) { try { this._mintAbort.abort(); } catch (_) {} this._mintAbort = null; }
    this._detachAndCancelTurn();
    if (this._dispatcher) { try { this._dispatcher.resetSession(); } catch (_) {} this._dispatcher = null; }
    if (this._client) {
      try { this._client.close(); } catch (_) {}
      this._client = null;
    }
    if (this._audio) { try { this._audio.dispose(); } catch (_) {} this._audio = null; }
    this._credRef?.revoke?.(); this._credRef = null; this._activeSecrets = [];
    this._suppressAudioUntilTurnBoundary = false; this._lastSentSceneContext = ''; this._muted = false;
    this._lastUserTranscript = ''; this._lastAssistantTranscript = ''; this._interimUserTranscript = ''; this._assistantAccum = '';
    this._setPhase(phase, error);
  }

  dispose() {
    this._disposed = true;
    this.endSession({ phase: 'idle' });
    this._history.clear();
    this._listeners.clear();
    this._onTranscriptEntry = null;
    this._onStateChange = null;
  }
}

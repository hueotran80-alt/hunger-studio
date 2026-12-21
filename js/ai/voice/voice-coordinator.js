/**
 * Track 4.8A Live Voice Coordinator.
 * Unifies explicit gesture start, PTT/Live mutual exclusion, BYOK credential-race protection,
 * ephemeral token minting, AudioWorklet capture + 24 kHz playback, Gemini Live WebSocket,
 * read-only Scene Intelligence tool dispatch, barge-in, Stop vs End Voice, and cleanup.
 * Uses TurnEpochController (`detachActive()` BEFORE `finalizeCancel()`) so late callbacks
 * from stopped sessions/turns never corrupt newer turns or leak microphone tracks.
 */
import { createTurnEpochController } from '../turn-epoch-controller.js';
import { redactSecrets } from '../provider-config.js';
import { VoiceAudioPipeline } from './audio-io.js';
import { GeminiLiveClient } from './gemini-live.js';
import { buildVoiceSceneContext, createVoiceToolDispatcher } from './voice-tool-dispatcher.js';
import {
  buildLiveSystemInstruction,
  sanitizeVoiceTranscript,
  mintGeminiRealtimeToken,
} from './voice-session-helpers.js';
export { buildLiveSystemInstruction, sanitizeVoiceTranscript };
const DEFAULT_INACTIVITY_SLEEP_MS = 105_000; // < Gemini's 120 s WS 1008 timeout, zero fake silent audio
export class LiveVoiceCoordinator {
  constructor(options = {}) {
    this._copilot = options.copilot || null; this._pttCoordinator = options.pttCoordinator || null;
    this._commandRegistry = options.commandRegistry || null; this._agent = options.agent || null;
    this._fetch = options.fetchImpl || ((url, init) => globalThis.fetch(url, init));
    this._audioFactory = options.audioFactory || ((opts) => new VoiceAudioPipeline(opts));
    this._clientFactory = options.clientFactory || ((opts) => new GeminiLiveClient(opts));
    this._dispatcherFactory = options.dispatcherFactory || ((opts) => createVoiceToolDispatcher(opts));
    this._sceneContextFn = options.sceneContextFn || (() => buildVoiceSceneContext({
      studio: this._copilot?.studio,
      sceneManager: typeof window !== 'undefined' ? window.sceneManager : null,
      engine: typeof window !== 'undefined' ? window.engine : null,
      agent: this._agent || (typeof window !== 'undefined' ? window.agent : null),
    }));
    this._onTranscriptEntry = typeof options.onTranscriptEntry === 'function' ? options.onTranscriptEntry : null;
    this._onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
    this._inactivityMs = Number.isFinite(options.inactivityMs) ? Math.max(200, options.inactivityMs) : DEFAULT_INACTIVITY_SLEEP_MS;
    this._turnCtrl = createTurnEpochController();
    this._sessionSeq = 0; this._activeSessionId = 0; this._phase = 'idle'; this._muted = false; this._rms = 0;
    this._error = null; this._interimUserTranscript = ''; this._lastUserTranscript = ''; this._lastAssistantTranscript = '';
    this._assistantAccum = ''; this._activePlaybackEpoch = 0;
    this._suppressAudioUntilTurnBoundary = false; this._lastSentSceneContext = '';
    this._audio = null; this._client = null; this._dispatcher = null; this._mintAbort = null;
    this._credRef = null; this._activeSecrets = []; this._inactivityTimer = null;
    this._batches = new Set();
    this._listeners = new Set(); this._starting = false;
    this._disposed = false;
    this._stats = { pcmFramesSent: 0, pcmChunksPlayed: 0, toolCallsHandled: 0, bargeIns: 0, turnsCompleted: 0 };
  }
  get phase() { return this._phase; }
  get isActive() { return this._phase !== 'idle' && this._phase !== 'error'; }
  get isStarting() { return this._starting; }
  get stats() { return { ...this._stats }; }
  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }
  getSnapshot() {
    return {
      phase: this._phase, active: this.isActive, sessionId: this._activeSessionId, muted: this._muted, rms: this._rms,
      lang: this._copilot?.settings?.voiceLang || 'vi-VN', model: this._copilot?.settings?.voiceLiveModel || 'gemini-4-live',
      voice: this._copilot?.settings?.voiceName || 'Kore', interimUserTranscript: this._interimUserTranscript,
      lastUserTranscript: this._lastUserTranscript, lastAssistantTranscript: this._lastAssistantTranscript,
      error: this._error, stats: { ...this._stats },
    };
  }
  _notify() {
    const snap = this.getSnapshot();
    this._onStateChange?.(snap);
    for (const fn of [...this._listeners]) {
      try { fn(snap); } catch (_) {}
    }
  }
  _setPhase(phase, error = null) {
    this._phase = phase;
    this._error = error;
    if (phase === 'idle' || phase === 'muted' || phase === 'error') this._rms = 0;
    this._notify();
  }
  _clearInactivityTimer() {
    if (this._inactivityTimer) { clearTimeout(this._inactivityTimer); this._inactivityTimer = null; }
  }
  _armInactivityTimer(sessionId) {
    this._clearInactivityTimer();
    if (!this._inactivityMs || this._phase === 'idle' || this._phase === 'error') return;
    this._inactivityTimer = setTimeout(() => {
      if (sessionId !== this._activeSessionId || this._phase === 'idle') return;
      // Only auto-sleep if no active model output or tool work is running.
      if (!['speaking', 'reconnecting'].includes(this._phase) && (!this._dispatcher || this._dispatcher.inFlightCount === 0)) {
        this.endSession({
          phase: 'error',
          error: {
            code: 'E_INACTIVITY',
            message: 'Đã đóng phiên do không có hoạt động. Bấm thử lại để tiếp tục.',
          },
        });
      } else {
        this._armInactivityTimer(sessionId);
      }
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
    if (existing) {
      const prev = this._turnCtrl.detachActive();
      prev?.finalizeCancel();
    }
    const turn = this._turnCtrl.beginTurn();
    if (turn) {
      turn.attachRuntime({
        stop: () => {
          if (sessionId !== this._activeSessionId) return;
          this._dispatcher?.cancelAll?.();
          this._assistantAccum = '';
          this._interimUserTranscript = '';
        },
      });
    }
    return turn;
  }
  _detachAndCancelTurn() {
    const prev = this._turnCtrl.detachActive();
    prev?.finalizeCancel();
  }
  _isCurrentSession(sessionId) {
    return !this._disposed && sessionId === this._activeSessionId && this._activeSessionId > 0;
  }
  async _mintEphemeralToken({ sessionId, credentialRef, model, lang, voice, signal }) {
    const { tokenResp, secrets } = await mintGeminiRealtimeToken({
      fetchImpl: this._fetch,
      credentialRef,
      model,
      lang,
      voice,
      signal,
      isStillCurrent: () => this._isCurrentSession(sessionId),
    });
    if (this._isCurrentSession(sessionId)) this._activeSecrets = [...secrets, tokenResp.ephemeralToken];
    return tokenResp;
  }
  async startSession() {
    if (this._disposed) return { ok: false, code: 'E_DISPOSED' };
    // Double-start guard.
    if (this._copilot?.isGenerating || this._copilot?._turnController?.getActiveTurn?.()?.isActive() || this._starting || this.isActive) return { ok: false, code: 'E_BUSY', alreadyActive: true };
    // Mutual exclusion with Basic PTT (Track 4.3.4).
    this._pttCoordinator?.stopPtt?.();
    let cred;
    try { cred = this._readGeminiByokCredential(); }
    catch { cred = { ok: false, code: 'E_BYOK_SCOPE', message: 'Kiểm tra cấu hình kết nối và khóa Gemini.' }; }
    if (!cred.ok) {
      this._setPhase('error', { code: cred.code, message: cred.message });
      return { ok: false, code: cred.code, message: cred.message };
    }
    const sessionId = ++this._sessionSeq;
    this._activeSessionId = sessionId; this._starting = true; this._muted = false;
    this._assistantAccum = ''; this._interimUserTranscript = '';
    this._lastUserTranscript = ''; this._lastAssistantTranscript = ''; this._credRef = cred.credentialRef;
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
        commandRegistry: this._commandRegistry || this._copilot?.commandRegistry || (typeof window !== 'undefined' ? (window.app?.commandRegistry || window.commandRegistry) : null),
        agent: this._agent || (typeof window !== 'undefined' ? window.agent : null),
        getSecrets: () => this._activeSecrets,
      });
      this._dispatcher = dispatcher;
      const audio = this._audioFactory({
        inputSampleRate: tokenResp.audioInputRateHz || 16000,
        outputSampleRate: tokenResp.audioOutputRateHz || 24000,
        onPcmFrame: (frame) => {
          if (!this._isCurrentSession(sessionId) || this._muted) return;
          if (this._client?.sendAudioChunk(frame.pcm, frame.sampleRate)) {
            this._stats.pcmFramesSent += 1;
            if (frame.rms > 0.008) this._armInactivityTimer(sessionId);
          }
        },
        onRms: (rms) => {
          if (!this._isCurrentSession(sessionId)) return;
          this._rms = this._muted ? 0 : rms;
          this._notify();
        },
        onPlaybackState: ({ playing }) => {
          if (!this._isCurrentSession(sessionId)) return;
          if (playing) {
            this._setPhase('speaking');
          } else if (this._phase === 'speaking') {
            this._setPhase(this._muted ? 'muted' : 'listening');
          }
        },
        onDeviceEnded: () => {
          if (!this._isCurrentSession(sessionId)) return;
          this.endSession({
            phase: 'error',
            error: { code: 'E_MIC_ENDED', message: 'Micro đã bị ngắt kết nối hoặc thu hồi quyền. Hãy kiểm tra thiết bị rồi bật lại.' },
          });
        },
      });
      this._audio = audio;
      const audioRes = await audio.start({ isCancelled });
      if (isCancelled()) {
        audio.dispose();
        return { ok: false, aborted: true, code: 'E_ABORTED' };
      }
      if (!audioRes?.ok) {
        this.endSession({ phase: 'error', error: { code: audioRes?.code || 'E_AUDIO_INIT', message: audioRes?.message || 'Không thể mở micro.' } });
        return { ok: false, code: audioRes?.code || 'E_AUDIO_INIT', message: audioRes?.message };
      }
      // Permission prompts can outlive the provider's one-minute session creation window.
      if (Date.now() - requestedAt >= 50000) tokenResp = await mint();
      if (isCancelled()) return { ok: false, aborted: true, code: 'E_ABORTED' };
      if (cred.credentialRef.readKey() !== this._activeSecrets[0]) {
        throw Object.assign(new Error('Khóa Gemini đã thay đổi.'), { code: 'E_BYOK_REVOKED' });
      }
      const sceneContext = redactSecrets(this._sceneContextFn(), this._activeSecrets);
      const systemInstruction = buildLiveSystemInstruction({ lang, sceneContext });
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
          onInputTranscript: ({ text, isFinal }) => {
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
            }
            this._syncSceneContextIfChanged(sessionId);
            this._notify();
          },
          onOutputTranscript: ({ text }) => {
            if (!this._isCurrentSession(sessionId) || this._suppressAudioUntilTurnBoundary) return;
            const clean = sanitizeVoiceTranscript(text, this._activeSecrets);
            if (!clean) return;
            this._ensureTurn(sessionId);
            this._assistantAccum = sanitizeVoiceTranscript(`${this._assistantAccum} ${clean}`, this._activeSecrets);
            this._lastAssistantTranscript = this._assistantAccum;
            this._notify();
          },
          onAudioChunk: ({ pcm, sampleRate }) => {
            if (!this._isCurrentSession(sessionId) || this._suppressAudioUntilTurnBoundary) return;
            const turn = this._ensureTurn(sessionId);
            if (!turn?.isActive()) return;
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
            this._detachAndCancelTurn();
            this._assistantAccum = '';
            this._setPhase(this._muted ? 'muted' : 'listening');
          },
          onToolCall: ({ functionCalls }) => {
            if (!this._isCurrentSession(sessionId)) return;
            if (this._suppressAudioUntilTurnBoundary) return;
            this._handleToolCalls(sessionId, functionCalls).catch(() => {
              if (this._isCurrentSession(sessionId)) this.endSession({ phase: 'error', error: { code: 'E_TOOL', message: 'Không thể đọc dữ liệu cảnh.' } });
            });
          },
          onToolCallCancellation: ({ ids }) => {
            if (!this._isCurrentSession(sessionId)) return;
            for (const batch of this._batches) {
              for (const id of ids) batch.delete(id.trim());
            }
            this._dispatcher?.cancelCallIds?.(ids);
          },
          onTurnComplete: ({ interactionStatus } = {}) => {
            if (!this._isCurrentSession(sessionId)) return;
            if (interactionStatus === 'IN_PROGRESS') return;
            this._dispatcher?.cancelAll?.();
            const wasSuppressed = this._suppressAudioUntilTurnBoundary;
            this._suppressAudioUntilTurnBoundary = false;
            if (!wasSuppressed && this._assistantAccum) {
              this._onTranscriptEntry?.({ role: 'assistant', text: this._assistantAccum });
            }
            this._assistantAccum = '';
            this._stats.turnsCompleted += 1;
            const active = this._turnCtrl.getActiveTurn();
            if (active) this._turnCtrl.finishTurn(active);
            this._syncSceneContextIfChanged(sessionId);
            if (!audio.playbackQueue?.isPlaying) {
              this._setPhase(this._muted ? 'muted' : 'listening');
            }
            this._armInactivityTimer(sessionId);
          },
          onError: (err) => {
            if (!this._isCurrentSession(sessionId)) return;
            this.endSession({ phase: 'error', error: { code: err.code, message: redactSecrets(err.message, this._activeSecrets) } });
          },
          onClose: ({ byUser, reason, code }) => {
            if (!this._isCurrentSession(sessionId) || byUser) return;
            const msg = reason
              ? redactSecrets(reason, this._activeSecrets)
              : `Kết nối Gemini Live đã đóng (mã ${code}).`;
            this.endSession({ phase: 'error', error: { code: `E_WS_${code || 1006}`, message: msg } });
          },
        },
      });
      this._client = client;
      await client.connect({
        wsBaseUrl: tokenResp.wsBaseUrl, ephemeralToken: tokenResp.ephemeralToken, model: tokenResp.model || model,
        voice: tokenResp.voice || voice, systemInstruction, functionDeclarations: dispatcher.getDeclarations(),
        forbiddenSecrets: this._activeSecrets.slice(0, 1), audioOutputRateHz: tokenResp.audioOutputRateHz || 24000, isCancelled,
      });
      if (isCancelled()) {
        client.close();
        audio.dispose();
        return { ok: false, aborted: true, code: 'E_ABORTED' };
      }
      return { ok: true, sessionId, model: tokenResp.model || model };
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
  async _handleToolCalls(sessionId, functionCalls = []) {
    if (!this._isCurrentSession(sessionId) || !this._dispatcher || !this._client) return;
    const turn = this._ensureTurn(sessionId);
    if (!turn) return;
    this._setPhase('working');
    const responses = [];
    const batch = new Set(functionCalls.map(call => String(call?.id || '').trim()));
    this._batches.add(batch);
    try {
      for (const call of functionCalls) {
        if (!batch.has(String(call?.id || '').trim())) continue;
        if (!this._isCurrentSession(sessionId) || !turn.isActive()) break;
        const out = await this._dispatcher.dispatchOne(call, {
          parentSignal: turn.signal,
          isStale: () => !this._isCurrentSession(sessionId) || !turn.isActive(),
        });
        if (!out?.skipped) {
          this._stats.toolCallsHandled += 1;
          responses.push(out);
        }
      }
    } finally {
      this._batches.delete(batch);
    }
    if (!this._isCurrentSession(sessionId) || !turn.isActive()) return;
    const valid = responses.filter(out => batch.has(out.id));
    if (valid.length && this._client.sendToolResponses(valid)) {
      this._setPhase('thinking');
    } else if (this._isCurrentSession(sessionId) && this._phase === 'working') {
      this._setPhase(this._muted ? 'muted' : 'listening');
    }
  }
  setMuted(muted) {
    if (!this.isActive) return false;
    this._muted = Boolean(muted);
    this._audio?.setMuted?.(this._muted);
    if (this._muted) {
      this._client?.sendAudioStreamEnd?.();
    }
    if (['listening','muted'].includes(this._phase)) this._setPhase(this._muted ? 'muted' : 'listening');
    else this._notify();
    this._armInactivityTimer(this._activeSessionId);
    return this._muted;
  }
  toggleMute() {
    return this.setMuted(!this._muted);
  }
  _syncSceneContextIfChanged(sessionId) {
    if (!this._isCurrentSession(sessionId) || !this._client?.isReady) return false;
    try {
      const next = redactSecrets(String(this._sceneContextFn() || '').trim(), this._activeSecrets);
      if (!next || next === this._lastSentSceneContext) return false;
      const sent = this._client.sendClientContextText(
        `Updated live scene snapshot (read-only):\n${next}`,
        { turnComplete: false },
      );
      if (sent) this._lastSentSceneContext = next;
      return sent;
    } catch {
      return false;
    }
  }
  handleCredentialChange(provider = null) {
    if (!this.isActive && !this._starting && !this._mintAbort) return false;
    if (provider && String(provider).trim().toLowerCase() !== 'gemini') return false;
    this.endSession({
      phase: 'error',
      error: { code: 'E_BYOK_REVOKED', message: 'Khóa Gemini BYOK đã thay đổi hoặc bị xóa. Phiên Live Voice đã đóng để bảo mật.' },
    });
    return true;
  }
  /** Stops the current AI turn & flushes playback WITHOUT closing the mic session. */
  stopTurn() {
    if (!this.isActive) return false;
    this._suppressAudioUntilTurnBoundary ||= Boolean(this._turnCtrl.getActiveTurn());
    const flushed = this._audio?.flushPlayback?.() || { epoch: this._activePlaybackEpoch + 1 };
    this._activePlaybackEpoch = flushed.epoch;
    this._detachAndCancelTurn();
    this._dispatcher?.cancelAll?.();
    this._assistantAccum = '';
    this._interimUserTranscript = '';
    this._setPhase(this._muted ? 'muted' : 'listening');
    return true;
  }
  /** Ends the entire Live Voice session and releases mic, AudioContexts, WS, timers, and secrets. */
  endSession({ phase = 'idle', error = null } = {}) {
    this._batches.clear();
    this._activeSessionId = 0; this._sessionSeq += 1; this._starting = false;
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
    this._lastUserTranscript = ''; this._lastAssistantTranscript = '';
    this._interimUserTranscript = ''; this._assistantAccum = '';
    this._setPhase(phase, error);
  }
  dispose() {
    this._disposed = true;
    this.endSession({ phase: 'idle' });
    this._listeners.clear();
    this._onTranscriptEntry = null;
    this._onStateChange = null;
  }
}

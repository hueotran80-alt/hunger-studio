/**
 * Track 4.8A Gemini Live WebSocket Client (v1beta BidiGenerateContentConstrained).
 * Verified against official Google Gemini Live API reference:
 *  - Ephemeral token passed as `?access_token=<token>` (never long-lived API key in URL)
 *  - Sends BidiGenerateContentSetup first and waits for setupComplete before streaming PCM16 audio
 *  - Uses `realtimeInput.audio` (16 kHz PCM16 LE mono) and `realtimeInput.audioStreamEnd` (never deprecated mediaChunks)
 *  - Handles serverContent (24 kHz PCM output, inputTranscription, interimInputTranscription,
 *    outputTranscription, interrupted, generationComplete, turnComplete, interactionStatus),
 *    toolCall, toolCallCancellation, sessionResumptionUpdate (in-memory only), and goAway
 *  - Zero fake silent PCM keepalives; strict socket-generation isolation so stale callbacks are dropped.
 */

import { validateVoiceShareImage } from '../ai-image-policy.js';
import { AI_PROVIDER_CATALOG } from '../provider-config.js';
import { decodeBase64ToBytes, encodeBytesToBase64 } from './audio-io.js';
import { redactSecrets } from '../secret-stream-redactor.js';

const DEFAULT_MAX_RECONNECTS = 2;
const DEFAULT_SETUP_TIMEOUT_MS = 12000;
const AUDIO_BACKPRESSURE_LIMIT = 48 * 1024;
const PRE_IMAGE_BACKPRESSURE_LIMIT = 32 * 1024;
const MAX_MEDIA_DRAIN_WINDOW_MS = 2000;
const MAX_MEDIA_DRAIN_ALLOWANCE_BYTES = 524_288;
const WIRE_UTF8_ENCODER = new TextEncoder();

function parseDurationMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, raw * 1000);
  const s = String(raw || '').trim();
  const m = s.match(/^(\d+(?:\.\d+)?)s$/i);
  if (m) return Math.round(Number(m[1]) * 1000);
  return 0;
}

function parseOutputAudioRate(mimeType, fallback = 24000) {
  const m = String(mimeType || '').match(/rate=(\d{4,6})/i);
  const parsed = m ? Number(m[1]) : fallback;
  return Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000 ? parsed : fallback;
}

export function buildGeminiLiveWsUrl({ wsBaseUrl, ephemeralToken, forbiddenSecrets = [] }) {
  const cleanToken = String(ephemeralToken || '').trim();
  if (!cleanToken) {
    throw Object.assign(new Error('Thiếu ephemeral token cho Gemini Live.'), { code: 'E_BYOK_TOKEN_MISSING' });
  }
  for (const sec of forbiddenSecrets) {
    const s = String(sec || '').trim();
    if (s && s.length >= 6 && (cleanToken === s || cleanToken.includes(s))) {
      throw Object.assign(new Error('Từ chối gắn API key dài hạn vào WebSocket URL.'), { code: 'E_SECRET_IN_WS_URL' });
    }
  }
  if (wsBaseUrl !== AI_PROVIDER_CATALOG.providers.gemini.realtime.wsBaseUrl) {
    throw Object.assign(new Error('Địa chỉ Gemini Live không hợp lệ.'), { code: 'E_UNTRUSTED_DESTINATION' });
  }
  const parsed = new URL(wsBaseUrl);
  parsed.searchParams.set('access_token', cleanToken);
  return parsed.toString();
}

export class GeminiLiveClient {
  constructor(options = {}) {
    this._wsFactory = options.wsFactory || ((url) => new globalThis.WebSocket(url));
    this._maxReconnects = Number.isInteger(options.maxReconnects) ? Math.max(0, options.maxReconnects) : DEFAULT_MAX_RECONNECTS;
    this._setupTimeoutMs = Number.isFinite(options.setupTimeoutMs) ? Math.max(200, options.setupTimeoutMs) : DEFAULT_SETUP_TIMEOUT_MS;
    this._now = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this._handlers = options.handlers || {};

    this._ws = null;
    this._socketGen = 0;
    this._setupReady = false;
    this._closedByUser = false;
    this._reconnectAttempts = 0;
    this._setupTimer = null;
    this._reconnectTimer = null;
    this._resumptionHandle = ''; // memory-only, NEVER persisted to storage/logs
    this._ephemeralToken = '';   // memory-only, cleared on close/dispose
    this._forbiddenSecrets = [];
    this._connectSpec = null;
    this._audioStreamOpen = false;
    this._outputRateHz = 24000;
    this._cancelSetup = null;
    this._mediaDrainBytes = 0;
    this._mediaDrainUntil = 0;
  }

  get isReady() { return Boolean(this._ws && this._setupReady && this._ws.readyState === 1); }
  get isOpen() { return Boolean(this._ws && (this._ws.readyState === 0 || this._ws.readyState === 1)); }
  get socketGeneration() { return this._socketGen; }
  get reconnectAttempts() { return this._reconnectAttempts; }
  get hasResumptionHandle() { return Boolean(this._resumptionHandle); }

  _redact(text) {
    return redactSecrets(String(text || ''), [
      ...this._forbiddenSecrets,
      ...(this._ephemeralToken ? [this._ephemeralToken] : []),
      ...(this._resumptionHandle ? [this._resumptionHandle] : []),
    ]);
  }

  _clearTimers() {
    if (this._setupTimer) { clearTimeout(this._setupTimer); this._setupTimer = null; }
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
  }

  async connect({
    wsBaseUrl,
    ephemeralToken,
    model,
    voice = 'Kore',
    systemInstruction = '',
    functionDeclarations = [],
    resumptionHandle = '',
    forbiddenSecrets = [],
    audioOutputRateHz = 24000,
    isCancelled = null,
    useResumption = true,
  }) {
    if (this._closedByUser) this._closedByUser = false;
    this._ephemeralToken = String(ephemeralToken || '').trim();
    this._forbiddenSecrets = Array.isArray(forbiddenSecrets) ? forbiddenSecrets.filter(Boolean).map(String) : [];
    this._outputRateHz = Number.isFinite(audioOutputRateHz) ? audioOutputRateHz : 24000;
    if (resumptionHandle) this._resumptionHandle = String(resumptionHandle);
    this._connectSpec = {
      wsBaseUrl,
      model: String(model || '').replace(/^models\//, ''),
      voice,
      systemInstruction,
      functionDeclarations,
      useResumption: Boolean(useResumption),
    };
    this._reconnectAttempts = 0;
    return this._openSocket({ isCancelled, isReconnect: false });
  }

  _buildSetupMessage() {
    const spec = this._connectSpec;
    const setup = {
      model: `models/${spec.model}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: spec.voice || 'Kore' } },
        },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
    };
    if (spec.useResumption) {
      setup.sessionResumption = this._resumptionHandle ? { handle: this._resumptionHandle } : {};
    }
    if (spec.systemInstruction) {
      setup.systemInstruction = { parts: [{ text: String(spec.systemInstruction) }] };
    }
    if (Array.isArray(spec.functionDeclarations) && spec.functionDeclarations.length > 0) {
      setup.tools = [{ functionDeclarations: spec.functionDeclarations }];
    }
    return { setup };
  }

  _openSocket({ isCancelled = null, isReconnect = false } = {}) {
    this._cancelSetup?.();
    this._detachSocket();
    const myGen = ++this._socketGen;
    this._setupReady = false;
    this._audioStreamOpen = false;

    let url;
    try {
      url = buildGeminiLiveWsUrl({
        wsBaseUrl: this._connectSpec.wsBaseUrl,
        ephemeralToken: this._ephemeralToken,
        forbiddenSecrets: this._forbiddenSecrets,
      });
    } catch (err) {
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const failSetup = (err) => {
        if (settled) return;
        settled = true;
        this._cancelSetup = null;
        this._clearTimers();
        if (myGen === this._socketGen) this._detachSocket();
        reject(err);
      };

      this._cancelSetup = () => failSetup(Object.assign(new Error('Đã hủy kết nối.'), { code: 'E_ABORTED' }));
      const isStale = () => this._closedByUser || myGen !== this._socketGen || Boolean(isCancelled?.());

      let ws;
      try {
        ws = this._wsFactory(url);
      } catch (err) {
        failSetup(Object.assign(new Error(this._redact(err?.message || 'Không thể mở WebSocket Gemini Live.')), { code: 'E_WS_ERROR' }));
        return;
      }
      this._ws = ws;
      if ('binaryType' in ws) ws.binaryType = 'arraybuffer';

      this._setupTimer = setTimeout(() => {
        if (!settled && myGen === this._socketGen) {
          failSetup(Object.assign(new Error('Hết thời gian chờ setupComplete từ Gemini Live.'), { code: 'E_SETUP_TIMEOUT' }));
        }
      }, this._setupTimeoutMs);

      const handleOpen = () => {
        if (isStale()) {
          failSetup(Object.assign(new Error('Phiên Live đã đóng trước khi hoàn tất kết nối.'), { code: 'E_ABORTED' }));
          return;
        }
        try {
          ws.send(JSON.stringify(this._buildSetupMessage()));
        } catch (err) {
          failSetup(Object.assign(new Error(this._redact(err?.message || 'Gửi setup Gemini Live thất bại.')), { code: 'E_WS_SEND' }));
        }
      };

      const handleMessage = async (ev) => {
        if (isStale()) return;
        let text = '';
        try {
          const data = ev?.data;
          if (typeof data === 'string') {
            text = data;
          } else if (data instanceof ArrayBuffer) {
            text = new TextDecoder().decode(data);
          } else if (ArrayBuffer.isView(data)) {
            text = new TextDecoder().decode(data);
          } else if (data && typeof data.text === 'function') {
            text = await data.text();
          }
        } catch {
          return;
        }
        if (isStale() || !text) return;
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          this._handlers.onError?.({ code: 'E_MALFORMED_MESSAGE', message: 'Nhận gói dữ liệu không hợp lệ từ Gemini Live.', recoverable: false });
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (msg.setupComplete && typeof msg.setupComplete === 'object' && !Array.isArray(msg.setupComplete)) {
          this._setupReady = true;
          if (this._setupTimer) { clearTimeout(this._setupTimer); this._setupTimer = null; }
          if (!settled) {
            settled = true;
            this._cancelSetup = null;
            this._handlers.onReady?.({ reconnected: isReconnect, generation: myGen });
            resolve({ ok: true, reconnected: isReconnect, generation: myGen });
          }
          return;
        }

        if (!this._setupReady) return;
        if (msg.sessionResumptionUpdate && typeof msg.sessionResumptionUpdate === 'object') {
          const upd = msg.sessionResumptionUpdate;
          if (upd.resumable === true && typeof upd.newHandle === 'string' && upd.newHandle.trim()) {
            this._resumptionHandle = upd.newHandle.trim();
          } else if (upd.resumable === false) {
            this._resumptionHandle = '';
          }
        }

        if (msg.goAway && typeof msg.goAway === 'object') {
          const timeLeftMs = parseDurationMs(msg.goAway.timeLeft);
          this._handlers.onGoAway?.({ timeLeftMs, generation: myGen });
          if (this._resumptionHandle && !this._closedByUser) {
            this._scheduleReconnect('go_away', Math.min(200, Math.max(50, timeLeftMs ? Math.floor(timeLeftMs * 0.2) : 100)));
          }
          return;
        }

        if (msg.toolCallCancellation && Array.isArray(msg.toolCallCancellation.ids)) {
          this._handlers.onToolCallCancellation?.({ ids: msg.toolCallCancellation.ids.map(String), generation: myGen });
        }

        if (msg.toolCall && Array.isArray(msg.toolCall.functionCalls) && msg.toolCall.functionCalls.length > 0) {
          this._handlers.onToolCall?.({ functionCalls: msg.toolCall.functionCalls, generation: myGen });
        }

        if (msg.serverContent && typeof msg.serverContent === 'object') {
          try { this._handleServerContent(msg.serverContent, myGen); }
          catch { this._handlers.onError?.({ code: 'E_BAD_AUDIO', message: 'Dữ liệu âm thanh không hợp lệ.' }); }
        }

        if (msg.usageMetadata && typeof msg.usageMetadata === 'object') {
          this._handlers.onUsage?.(msg.usageMetadata);
        }
      };

      const handleError = () => {
        if (isStale()) return;
        const errObj = { code: 'E_WS_ERROR', message: 'Lỗi kết nối WebSocket tới Gemini Live.', generation: myGen };
        if (!settled) failSetup(Object.assign(new Error(errObj.message), { code: errObj.code }));
        // After setup, close carries the status and controls bounded resumption.
      };

      const handleClose = (ev) => {
        if (myGen !== this._socketGen || this._ws !== ws) return;
        this._setupReady = false;
        this._clearTimers();
        const code = Number(ev?.code) || 1006;
        const reason = this._redact(ev?.reason || '');
        if (!settled) {
          failSetup(Object.assign(new Error(reason || `Kết nối Gemini Live bị đóng (mã ${code}).`), { code: `E_WS_${code}`, wsCloseCode: code }));
          return;
        }
        const canResume = Boolean(
          this._resumptionHandle
          && this._ephemeralToken
          && this._reconnectAttempts < this._maxReconnects
          && ![1000, 1007, 1008].includes(code),
        );
        if (canResume) {
          this._scheduleReconnect(`close_${code}`, 350);
          return;
        }
        this._handlers.onClose?.({ code, reason, byUser: false, generation: myGen });
      };

      ws.addEventListener('open', handleOpen);
      ws.addEventListener('message', handleMessage);
      ws.addEventListener('error', handleError);
      ws.addEventListener('close', handleClose);
    });
  }

  _handleServerContent(sc, gen) {
    if (sc.interrupted === true) {
      this._handlers.onInterrupted?.({ generation: gen });
    }
    if (sc.interimInputTranscription && typeof sc.interimInputTranscription.text === 'string') {
      this._handlers.onInputTranscript?.({ text: sc.interimInputTranscription.text, isFinal: false, languageCode: sc.interimInputTranscription.languageCode || '', generation: gen });
    }
    if (sc.inputTranscription && typeof sc.inputTranscription.text === 'string') {
      const hasExplicitFinished = typeof sc.inputTranscription.finished === 'boolean';
      const explicitFinished = sc.inputTranscription.finished === true;
      this._handlers.onInputTranscript?.({
        text: sc.inputTranscription.text,
        isFinal: sc.inputTranscription.finished !== false,
        finished: explicitFinished,
        hasExplicitFinished,
        languageCode: sc.inputTranscription.languageCode || '',
        generation: gen,
      });
    }
    if (sc.outputTranscription && typeof sc.outputTranscription.text === 'string') {
      this._handlers.onOutputTranscript?.({ text: sc.outputTranscription.text, languageCode: sc.outputTranscription.languageCode || '', generation: gen });
    }
    const parts = !sc.interrupted && Array.isArray(sc.modelTurn?.parts) ? sc.modelTurn.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object' || part.thought === true) continue;
      if (part.inlineData && typeof part.inlineData.data === 'string' && /^audio\/pcm/i.test(String(part.inlineData.mimeType || ''))) {
        const bytes = decodeBase64ToBytes(part.inlineData.data);
        const rate = parseOutputAudioRate(part.inlineData.mimeType, this._outputRateHz);
        if (bytes.byteLength >= 2) {
          this._handlers.onAudioChunk?.({ pcm: bytes, sampleRate: rate, generation: gen });
        }
      } else if (typeof part.text === 'string' && part.text.trim()) {
        this._handlers.onOutputText?.({ text: part.text, generation: gen });
      }
    }
    if (sc.generationComplete === true) {
      this._handlers.onGenerationComplete?.({ generation: gen });
    }
    if (sc.turnComplete === true) {
      this._handlers.onTurnComplete?.({ interactionStatus: sc.interactionStatus || 'IDLE', generation: gen });
    }
  }

  _scheduleReconnect(reason, delayMs = 300) {
    if (this._closedByUser || this._reconnectTimer || this._reconnectAttempts >= this._maxReconnects) return;
    this._reconnectAttempts += 1;
    const attempt = this._reconnectAttempts;
    this._socketGen += 1;
    this._detachSocket();
    this._handlers.onReconnecting?.({ attempt, maxAttempts: this._maxReconnects, reason });
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._closedByUser || !this._connectSpec || !this._ephemeralToken) return;
      this._openSocket({ isReconnect: true }).catch((err) => {
        if (!this._closedByUser) {
          this._handlers.onClose?.({ code: err?.wsCloseCode || 1006, reason: this._redact(err?.message || 'Reconnect failed'), byUser: false, generation: this._socketGen });
        }
      });
    }, delayMs);
  }

  _sendJson(obj) {
    if (!this.isReady) return false;
    try {
      this._ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  _refreshMediaDrain(buffered) {
    if (this._mediaDrainBytes > 0 && (buffered <= AUDIO_BACKPRESSURE_LIMIT || this._now() > this._mediaDrainUntil)) {
      this._mediaDrainBytes = 0;
      this._mediaDrainUntil = 0;
    }
  }

  sendAudioChunk(pcmArrayBuffer, sampleRate = 16000) {
    if (!this.isReady || !pcmArrayBuffer) return false;
    const buffered = Number(this._ws.bufferedAmount) || 0;
    this._refreshMediaDrain(buffered);
    if (buffered > AUDIO_BACKPRESSURE_LIMIT + this._mediaDrainBytes) {
      this._handlers.onError?.({ code: 'E_BACKPRESSURE', message: 'Mạng quá chậm. Hãy kết nối lại.' });
      return false;
    }
    this._audioStreamOpen = true;
    return this._sendJson({
      realtimeInput: {
        audio: {
          mimeType: `audio/pcm;rate=${Math.round(sampleRate)}`,
          data: encodeBytesToBase64(pcmArrayBuffer),
        },
      },
    });
  }

  sendVideoFrame({ mimeType, data } = {}) {
    if (!this.isReady) return { ok: false, code: 'E_NOT_READY', message: 'Phiên Live Voice chưa sẵn sàng.' };
    const frame = validateVoiceShareImage('data:' + mimeType + ';base64,' + data);
    if (!frame.ok || frame.cleanB64 !== data || frame.mimeType !== mimeType) return { ok: false, code: frame.code || 'E_INVALID_IMAGE_URL', message: frame.message || 'Khung ảnh không hợp lệ.' };
    const buffered = Number(this._ws.bufferedAmount) || 0;
    this._refreshMediaDrain(buffered);
    if (this._mediaDrainBytes > 0 || buffered > PRE_IMAGE_BACKPRESSURE_LIMIT) {
      return { ok: false, code: 'E_BACKPRESSURE', message: 'Đường truyền đang bận; chưa gửi ảnh để giữ ổn định âm thanh.' };
    }
    const payload = JSON.stringify({ realtimeInput: { video: { mimeType, data } } });
    const wireBytes = WIRE_UTF8_ENCODER.encode(payload).byteLength;
    try { this._ws.send(payload); }
    catch { return { ok: false, code: 'E_WS_SEND', message: 'Không thể gửi khung ảnh qua WebSocket.' }; }
    this._mediaDrainBytes = Math.min(MAX_MEDIA_DRAIN_ALLOWANCE_BYTES, wireBytes + 4096);
    this._mediaDrainUntil = this._now() + MAX_MEDIA_DRAIN_WINDOW_MS;
    return { ok: true, wireBytes, mimeType };
  }

  sendAudioStreamEnd() {
    if (!this.isReady || !this._audioStreamOpen) return false;
    this._audioStreamOpen = false;
    return this._sendJson({ realtimeInput: { audioStreamEnd: true } });
  }

  sendClientContextText(text, { turnComplete = false } = {}) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    return this._sendJson({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text: clean }] }],
        turnComplete: Boolean(turnComplete),
      },
    });
  }

  sendToolResponses(functionResponses = []) {
    if (!Array.isArray(functionResponses) || functionResponses.length === 0) return false;
    return this._sendJson({ toolResponse: { functionResponses } });
  }

  _detachSocket() {
    const ws = this._ws;
    this._ws = null;
    this._setupReady = false;
    this._mediaDrainBytes = 0;
    this._mediaDrainUntil = 0;
    if (ws) {
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000, 'client_closed');
      } catch (_) {}
    }
  }

  close() {
    this._closedByUser = true;
    this._cancelSetup?.();
    this._socketGen += 1;
    this._clearTimers();
    try {
      if (this._ws && this._ws.readyState === 1 && this._audioStreamOpen) {
        this._audioStreamOpen = false;
        this._ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      }
    } catch (_) {}
    this._detachSocket();
    this._ephemeralToken = '';
    this._resumptionHandle = '';
    this._forbiddenSecrets = [];
    this._connectSpec = null;
  }
}

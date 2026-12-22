/**
 * Track 4.8A Voice Audio I/O Pipeline.
 * Owns microphone MediaStream lifecycle (late-grant safe, revoke/ended aware), AudioWorklet registration,
 * base64/PCM16 codecs, and epoch-safe 24 kHz Web Audio playback queue with bounded backpressure & instant flush.
 */

export const DEFAULT_INPUT_RATE_HZ = 16000;
export const DEFAULT_OUTPUT_RATE_HZ = 24000;
export const MAX_PLAYBACK_QUEUE_SECONDS = 24;
export const MAX_BUFFERED_AHEAD_SECONDS = 10;

export function decodePcm16LeToFloat32(pcmInput) {
  let view;
  if (pcmInput instanceof ArrayBuffer) {
    view = new DataView(pcmInput);
  } else if (ArrayBuffer.isView(pcmInput)) {
    view = new DataView(pcmInput.buffer, pcmInput.byteOffset, pcmInput.byteLength);
  } else {
    return new Float32Array(0);
  }
  const sampleCount = Math.floor(view.byteLength / 2);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const s = view.getInt16(i * 2, true);
    out[i] = s < 0 ? s / 32768 : s / 32767;
  }
  return out;
}

export function encodeBytesToBase64(bytesInput) {
  const bytes = bytesInput instanceof Uint8Array
    ? bytesInput
    : (bytesInput instanceof ArrayBuffer ? new Uint8Array(bytesInput) : new Uint8Array(bytesInput.buffer, bytesInput.byteOffset, bytesInput.byteLength));
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function decodeBase64ToBytes(b64) {
  const clean = String(b64 || '').trim();
  if (!clean) return new Uint8Array(0);
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Epoch-safe Web Audio playback scheduler for 24 kHz mono PCM16 chunks.
 * Guarantees instant flush (<50ms), stale-audio rejection, bounded memory, and zero cumulative latency drift.
 */
export class PcmPlaybackQueue {
  constructor(audioContext, options = {}) {
    this._ctx = audioContext;
    this._defaultRate = Number.isFinite(options.sampleRate) ? options.sampleRate : DEFAULT_OUTPUT_RATE_HZ;
    this._maxQueueSamples = Math.max(
      this._defaultRate,
      Math.round((options.maxQueueSeconds || MAX_PLAYBACK_QUEUE_SECONDS) * this._defaultRate),
    );
    this._maxAheadSec = Number.isFinite(options.maxAheadSeconds) ? options.maxAheadSeconds : MAX_BUFFERED_AHEAD_SECONDS;
    this._onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
    this._onOverflow = typeof options.onOverflow === 'function' ? options.onOverflow : null;

    this._epoch = 0;
    this._nextStartTime = 0;
    this._activeSources = new Set();
    this._scheduledSamples = 0;
    this._playing = false;
    this._disposed = false;
    this._droppedChunks = 0;
    this._lastFlushAtMs = 0;
    this._totalEnqueuedSamples = 0;
    this._totalScheduledSources = 0;
  }

  get epoch() { return this._epoch; }
  get isPlaying() { return this._playing; }
  get activeSourceCount() { return this._activeSources.size; }
  get droppedChunkCount() { return this._droppedChunks; }
  get scheduledSamples() { return this._scheduledSamples; }
  get totalEnqueuedSamples() { return this._totalEnqueuedSamples; }
  get totalScheduledSources() { return this._totalScheduledSources; }


  enqueuePcm16(pcmBytes, { epoch = this._epoch, sampleRate = this._defaultRate } = {}) {
    if (this._disposed || !this._ctx) return { accepted: false, reason: 'disposed' };
    if (epoch !== this._epoch) {
      this._droppedChunks += 1;
      return { accepted: false, reason: 'stale_epoch' };
    }
    const floats = decodePcm16LeToFloat32(pcmBytes);
    if (floats.length === 0) return { accepted: false, reason: 'empty' };

    const rate = Number.isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 96000
      ? sampleRate
      : this._defaultRate;

    if (this._scheduledSamples + floats.length > this._maxQueueSamples) {
      this._droppedChunks += 1;
      this._onOverflow?.({ scheduledSamples: this._scheduledSamples, maxQueueSamples: this._maxQueueSamples });
      return { accepted: false, reason: 'backpressure' };
    }

    const now = Number(this._ctx.currentTime) || 0;
    if (this._nextStartTime < now + 0.01 || this._activeSources.size === 0) {
      this._nextStartTime = now + 0.02;
    } else if (this._nextStartTime - now > this._maxAheadSec) {
      // Prevent unbounded latency drift if provider emits faster than real time.
      this._droppedChunks += 1;
      this._onOverflow?.({ aheadSeconds: this._nextStartTime - now, maxAheadSeconds: this._maxAheadSec });
      return { accepted: false, reason: 'ahead_cap' };
    }

    const buffer = this._ctx.createBuffer(1, floats.length, rate);
    buffer.getChannelData(0).set(floats);
    const source = this._ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this._ctx.destination);

    const startAt = this._nextStartTime;
    const durationSec = floats.length / rate;
    try {
      source.start(startAt);
    } catch {
      try { source.disconnect(); } catch (_) {}
      return { accepted: false, reason: 'start_failed' };
    }
    this._nextStartTime = startAt + durationSec;
    this._scheduledSamples += floats.length;
    this._totalEnqueuedSamples += floats.length;
    this._totalScheduledSources += 1;

    const myEpoch = this._epoch;
    this._activeSources.add(source);
    if (!this._playing) {
      this._playing = true;
      this._onStateChange?.({ playing: true, epoch: myEpoch });
    }

    source.onended = () => {
      source.onended = null;
      this._activeSources.delete(source);
      try { source.disconnect(); } catch (_) {}
      if (myEpoch !== this._epoch || this._disposed) return;
      this._scheduledSamples = Math.max(0, this._scheduledSamples - floats.length);
      if (this._activeSources.size === 0 && this._playing) {
        this._playing = false;
        this._nextStartTime = 0;
        this._scheduledSamples = 0;
        this._onStateChange?.({ playing: false, epoch: myEpoch });
      }
    };

    return { accepted: true, samples: floats.length, startAt, durationSec, epoch: myEpoch };
  }

  flush() {
    this._epoch += 1;
    this._lastFlushAtMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const sources = [...this._activeSources];
    this._activeSources.clear();
    for (const src of sources) {
      src.onended = null;
      try { src.stop(0); } catch (_) { try { src.stop(); } catch (_) {} }
      try { src.disconnect(); } catch (_) {}
    }
    this._scheduledSamples = 0;
    this._nextStartTime = 0;
    const wasPlaying = this._playing;
    this._playing = false;
    if (wasPlaying) {
      this._onStateChange?.({ playing: false, epoch: this._epoch, flushed: true });
    }
    return { stoppedSources: sources.length, epoch: this._epoch };
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.flush();
    this._onStateChange = null;
    this._onOverflow = null;
  }
}

export function resolveDefaultWorkletUrl() {
  return new URL('./pcm-worklet.js', import.meta.url).href;
}

function stopStreamTracks(stream) {
  if (!stream || typeof stream.getTracks !== 'function') return;
  for (const t of stream.getTracks()) {
    try { t.stop(); } catch (_) {}
  }
}

/**
 * Owns microphone MediaStream + AudioContext + AudioWorkletNode + PcmPlaybackQueue for one Live Voice session.
 */
export class VoiceAudioPipeline {
  constructor(options = {}) {
    this._inputRate = Number.isFinite(options.inputSampleRate) ? options.inputSampleRate : DEFAULT_INPUT_RATE_HZ;
    this._outputRate = Number.isFinite(options.outputSampleRate) ? options.outputSampleRate : DEFAULT_OUTPUT_RATE_HZ;
    this._mediaDevices = options.mediaDevices || (typeof navigator !== 'undefined' ? navigator.mediaDevices : null);
    this._audioContextFactory = options.audioContextFactory || ((opts) => new (globalThis.AudioContext || globalThis.webkitAudioContext)(opts));
    this._workletNodeFactory = options.workletNodeFactory || ((ctx, name, opts) => new globalThis.AudioWorkletNode(ctx, name, opts));
    this._workletUrl = options.workletUrl || resolveDefaultWorkletUrl();
    this._onPcmFrame = typeof options.onPcmFrame === 'function' ? options.onPcmFrame : null;
    this._onRms = typeof options.onRms === 'function' ? options.onRms : null;
    this._onPlaybackState = typeof options.onPlaybackState === 'function' ? options.onPlaybackState : null;
    this._onDeviceEnded = typeof options.onDeviceEnded === 'function' ? options.onDeviceEnded : null;
    this._onOverflow = typeof options.onOverflow === 'function' ? options.onOverflow : null;

    this._stream = null;
    this._captureCtx = null;
    this._playbackCtx = null;
    this._sourceNode = null;
    this._workletNode = null;
    this._playbackQueue = null;
    this._trackEndHandlers = [];
    this._muted = false;
    this._started = false;
    this._disposed = false;
    this._startEpoch = 0;
  }

  get isStarted() { return this._started && !this._disposed; }
  get isMuted() { return this._muted; }
  get isDisposed() { return this._disposed; }
  get playbackQueue() { return this._playbackQueue; }
  get captureSampleRate() { return this._captureCtx?.sampleRate || 0; }
  get playbackSampleRate() { return this._playbackCtx?.sampleRate || 0; }
  get activeMicTrackCount() {
    if (!this._stream || typeof this._stream.getTracks !== 'function') return 0;
    return this._stream.getTracks().filter((t) => t.readyState !== 'ended').length;
  }

  async start({ isCancelled = null } = {}) {
    if (this._disposed) return { ok: false, code: 'E_ABORTED', message: 'Audio pipeline đã đóng.' };
    if (this._started) return { ok: true, alreadyStarted: true };
    if (!this._mediaDevices || typeof this._mediaDevices.getUserMedia !== 'function') {
      return { ok: false, code: 'E_MIC_UNSUPPORTED', message: 'Trình duyệt không hỗ trợ getUserMedia microphone.' };
    }
    const myEpoch = ++this._startEpoch;
    const stale = () => this._disposed || myEpoch !== this._startEpoch || Boolean(isCancelled?.());

    let stream;
    try {
      stream = await this._mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      if (stale()) return { ok: false, aborted: true, code: 'E_ABORTED', message: 'Đã hủy mở micro.' };
      const name = String(err?.name || '');
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        return { ok: false, code: 'E_MIC_DENIED', message: 'Quyền micro bị từ chối. Hãy cấp quyền microphone trên thanh địa chỉ trình duyệt rồi thử lại.' };
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        return { ok: false, code: 'E_MIC_NOT_FOUND', message: 'Không tìm thấy thiết bị micro khả dụng.' };
      }
      return { ok: false, code: 'E_MIC_ERROR', message: err?.message || 'Không thể mở micro.' };
    }

    if (stale()) {
      stopStreamTracks(stream);
      return { ok: false, aborted: true, code: 'E_ABORTED', message: 'Đã hủy micro được cấp quyền muộn sau khi đóng phiên.' };
    }

    this._stream = stream;
    try {
      this._captureCtx = this._audioContextFactory({});
      this._playbackCtx = this._audioContextFactory({ sampleRate: this._outputRate });
      if (typeof this._captureCtx.resume === 'function' && this._captureCtx.state === 'suspended') {
        await this._captureCtx.resume();
      }
      if (typeof this._playbackCtx.resume === 'function' && this._playbackCtx.state === 'suspended') {
        await this._playbackCtx.resume();
      }
      if (stale()) {
        this.dispose();
        return { ok: false, aborted: true, code: 'E_ABORTED', message: 'Đã đóng phiên khi khởi tạo AudioContext.' };
      }
      if (!this._captureCtx.audioWorklet || typeof this._captureCtx.audioWorklet.addModule !== 'function') {
        this.dispose();
        return { ok: false, code: 'E_WORKLET_UNSUPPORTED', message: 'Trình duyệt không hỗ trợ AudioWorklet.' };
      }
      await this._captureCtx.audioWorklet.addModule(this._workletUrl);
      if (stale()) {
        this.dispose();
        return { ok: false, aborted: true, code: 'E_ABORTED', message: 'Đã đóng phiên khi nạp AudioWorklet.' };
      }

      this._sourceNode = this._captureCtx.createMediaStreamSource(stream);
      this._workletNode = this._workletNodeFactory(this._captureCtx, 'wbs-pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
        processorOptions: {
          inputSampleRate: this._captureCtx.sampleRate || 48000,
          targetRate: this._inputRate,
          frameSamples: 320,
        },
      });
      this._workletNode.port.onmessage = (ev) => {
        if (this._disposed || myEpoch !== this._startEpoch) return;
        const msg = ev && ev.data;
        if (!msg) return;
        // A blocked render thread can deliver seconds of worklet buffers in one task burst.
        // Discard stale capture on the same AudioContext clock before it reaches the socket.
        if (Number.isFinite(msg.capturedAt) && this._captureCtx.currentTime - msg.capturedAt > 0.4) return;
        if (msg.type === 'frame' && !this._muted) {
          this._onPcmFrame?.(msg);
        } else if (msg.type === 'rms') {
          this._onRms?.(this._muted ? 0 : (msg.rms || 0));
        }
      };
      this._sourceNode.connect(this._workletNode);
      this._playbackQueue = new PcmPlaybackQueue(this._playbackCtx, {
        sampleRate: this._outputRate,
        onStateChange: (st) => {
          if (!this._disposed && myEpoch === this._startEpoch) this._onPlaybackState?.(st);
        },
        onOverflow: (info) => {
          if (!this._disposed && myEpoch === this._startEpoch) this._onOverflow?.(info);
        },
      });

      const tracks = typeof stream.getTracks === 'function' ? stream.getTracks() : [];
      for (const track of tracks) {
        const handler = () => {
          if (this._disposed || myEpoch !== this._startEpoch) return;
          this._onDeviceEnded?.({ label: track.label || 'microphone' });
        };
        if (typeof track.addEventListener === 'function') {
          track.addEventListener('ended', handler, { once: true });
          this._trackEndHandlers.push([track, handler]);
        }
      }

      if (this._muted) this.setMuted(true);
      this._started = true;
      return {
        ok: true,
        inputSampleRate: this._captureCtx.sampleRate || 48000,
        outputSampleRate: this._playbackCtx.sampleRate || this._outputRate,
      };
    } catch (err) {
      this.dispose();
      return { ok: false, code: 'E_AUDIO_INIT', message: err?.message || 'Khởi tạo âm thanh AudioWorklet thất bại.' };
    }
  }

  setMuted(muted) {
    this._muted = Boolean(muted);
    if (this._stream && typeof this._stream.getAudioTracks === 'function') {
      for (const t of this._stream.getAudioTracks()) {
        try { t.enabled = !this._muted; } catch (_) {}
      }
    }
    try {
      this._workletNode?.port?.postMessage?.({ type: 'mute', muted: this._muted });
    } catch (_) {}
    if (this._muted) this._onRms?.(0);
    return this._muted;
  }

  enqueueOutputPcm16(pcmBytes, opts = {}) {
    if (!this._playbackQueue || this._disposed) return { accepted: false, reason: 'disposed' };
    return this._playbackQueue.enqueuePcm16(pcmBytes, opts);
  }

  flushPlayback() {
    if (!this._playbackQueue) return { stoppedSources: 0, epoch: 0 };
    return this._playbackQueue.flush();
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._startEpoch += 1;
    this._started = false;

    for (const [track, handler] of this._trackEndHandlers) {
      try { track.removeEventListener('ended', handler); } catch (_) {}
    }
    this._trackEndHandlers = [];

    if (this._workletNode) {
      try { this._workletNode.port?.postMessage?.({ type: 'stop' }); } catch (_) {}
      try { if (this._workletNode.port) this._workletNode.port.onmessage = null; } catch (_) {}
      try { this._workletNode.disconnect(); } catch (_) {}
      this._workletNode = null;
    }
    if (this._sourceNode) {
      try { this._sourceNode.disconnect(); } catch (_) {}
      this._sourceNode = null;
    }
    stopStreamTracks(this._stream);
    this._stream = null;

    if (this._playbackQueue) {
      this._playbackQueue.dispose();
      this._playbackQueue = null;
    }
    const closeCtx = (ctx) => {
      if (!ctx) return;
      try {
        if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
          const p = ctx.close();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        }
      } catch (_) {}
    };
    closeCtx(this._captureCtx);
    closeCtx(this._playbackCtx);
    this._captureCtx = null;
    this._playbackCtx = null;
    this._onPcmFrame = null;
    this._onRms = null;
    this._onPlaybackState = null;
    this._onDeviceEnded = null;
    this._onOverflow = null;
  }
}

/**
 * Track 4.8A AudioWorkletProcessor — Classic script (zero import/export for full cross-browser WorkletGlobalScope parity).
 * Captures mono mic audio at any AudioContext sampleRate (e.g. 44.1 kHz, 48 kHz, 16 kHz) and any quantum size
 * (not hardcoded to 128 samples), applies a 4th-order cascaded Butterworth anti-aliasing low-pass when downsampling,
 * performs phase-continuous linear resampling to 16 kHz signed PCM16 LE mono, frames 20 ms chunks (320 samples),
 * and reports RMS loudness with minimal audio-thread allocation.
 */
(function initWbsPcmCapture() {
  const TARGET_RATE = 16000;
  const FRAME_SAMPLES = 320; // 20 ms at 16 kHz
  const METER_INTERVAL_FRAMES = 2; // report RMS every ~40 ms even while muted

  function makeBiquadLowpass(sampleRate, cutoffHz, q) {
    const clampedCut = Math.max(50, Math.min(cutoffHz, sampleRate * 0.45));
    const w0 = (2 * Math.PI * clampedCut) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    return {
      b0: ((1 - cosW0) * 0.5) / a0,
      b1: (1 - cosW0) / a0,
      b2: ((1 - cosW0) * 0.5) / a0,
      a1: (-2 * cosW0) / a0,
      a2: (1 - alpha) / a0,
      z1: 0,
      z2: 0,
    };
  }

  function stepBiquad(s, x) {
    const y = s.b0 * x + s.z1;
    s.z1 = s.b1 * x - s.a1 * y + s.z2;
    s.z2 = s.b2 * x - s.a2 * y;
    return y;
  }

  function createResamplerCore(inputSampleRate, targetRate = TARGET_RATE, frameSamples = FRAME_SAMPLES) {
    const inRate = Number.isFinite(inputSampleRate) && inputSampleRate > 0 ? inputSampleRate : targetRate;
    const outRate = Number.isFinite(targetRate) && targetRate > 0 ? targetRate : TARGET_RATE;
    const step = inRate / outRate;
    const needFilter = inRate > outRate + 1;
    const cutoff = outRate * 0.42; // 6720 Hz cutoff for 16 kHz output
    const lp1 = needFilter ? makeBiquadLowpass(inRate, cutoff, 0.5411961) : null;
    const lp2 = needFilter ? makeBiquadLowpass(inRate, cutoff, 1.3065630) : null;

    let phase = 0; // fractional sample index relative to current filtered block
    let prevSample = 0;
    let hasPrev = false;
    let workBuf = new Float32Array(1024);
    const frameBuf = new Int16Array(frameSamples);
    let frameLen = 0;
    let frameSumSq = 0;
    let muted = false;
    let muteMeterSamples = 0;
    let muteSumSq = 0;

    function reset() {
      phase = 0;
      prevSample = 0;
      hasPrev = false;
      frameLen = 0;
      frameSumSq = 0;
      muteMeterSamples = 0;
      muteSumSq = 0;
      if (lp1) { lp1.z1 = 0; lp1.z2 = 0; }
      if (lp2) { lp2.z1 = 0; lp2.z2 = 0; }
    }

    function pushSample(sample, framesOut) {
      const clamped = sample > 1 ? 1 : (sample < -1 ? -1 : sample);
      const q = clamped < 0 ? Math.max(-32768, Math.round(clamped * 32768)) : Math.min(32767, Math.round(clamped * 32767));
      frameSumSq += clamped * clamped;
      frameBuf[frameLen++] = q;
      if (frameLen >= frameSamples) {
        const rms = Math.sqrt(frameSumSq / frameSamples);
        const copy = new Int16Array(frameSamples);
        copy.set(frameBuf);
        framesOut.push({ pcm: copy.buffer, rms, samples: frameSamples, sampleRate: outRate });
        frameLen = 0;
        frameSumSq = 0;
      }
    }

    function processBlock(channelData, onFrame, onMeter) {
      if (!channelData || channelData.length === 0) return;
      const n = channelData.length;
      if (muted) {
        for (let i = 0; i < n; i += 1) {
          const s = channelData[i];
          muteSumSq += s * s;
        }
        muteMeterSamples += n;
        const meterEvery = Math.max(128, Math.round(inRate * 0.04));
        if (muteMeterSamples >= meterEvery) {
          const rms = Math.sqrt(muteSumSq / muteMeterSamples);
          muteMeterSamples = 0;
          muteSumSq = 0;
          if (onMeter) onMeter(rms);
        }
        return;
      }

      if (workBuf.length < n) workBuf = new Float32Array(n * 2);
      for (let i = 0; i < n; i += 1) {
        let x = channelData[i];
        if (!Number.isFinite(x)) x = 0;
        if (needFilter) {
          x = stepBiquad(lp2, stepBiquad(lp1, x));
        }
        workBuf[i] = x;
      }

      const framesOut = [];
      if (!needFilter && Math.abs(step - 1) < 1e-6) {
        for (let i = 0; i < n; i += 1) pushSample(workBuf[i], framesOut);
      } else {
        if (!hasPrev) {
          prevSample = workBuf[0];
          hasPrev = true;
        }
        // Index -1 corresponds to prevSample, indices 0..n-1 correspond to workBuf[0..n-1].
        while (phase < n) {
          let sample;
          if (phase < 0) {
            const frac = phase + 1;
            sample = prevSample + (workBuf[0] - prevSample) * frac;
          } else {
            const idx = Math.floor(phase);
            const frac = phase - idx;
            const s0 = workBuf[idx];
            const s1 = idx + 1 < n ? workBuf[idx + 1] : workBuf[idx];
            if (idx + 1 >= n) break;
            sample = s0 + (s1 - s0) * frac;
          }
          pushSample(sample, framesOut);
          phase += step;
        }
        prevSample = workBuf[n - 1];
        phase -= n;
      }

      for (let i = 0; i < framesOut.length; i += 1) onFrame(framesOut[i]);
    }

    return {
      processBlock,
      setMuted(nextMuted) {
        if (muted !== Boolean(nextMuted)) reset();
        muted = Boolean(nextMuted);
      },
      reset,
      get sampleRate() { return outRate; },
      get frameSamples() { return frameSamples; },
    };
  }

  // Expose core factory for deterministic Node/vm unit testing (zero duplicate DSP math).
  if (typeof globalThis !== 'undefined' && typeof AudioWorkletProcessor === 'undefined') {
    globalThis.__wbsCreatePcmResamplerCore = createResamplerCore;
  }

  if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
    class WbsPcmCaptureProcessor extends AudioWorkletProcessor {
      constructor(options) {
        super();
        const opts = (options && options.processorOptions) || {};
        this._core = createResamplerCore(
          typeof sampleRate !== 'undefined' ? sampleRate : opts.inputSampleRate || 48000,
          opts.targetRate || TARGET_RATE,
          opts.frameSamples || FRAME_SAMPLES,
        );
        this._stopped = false;
        this._meterCount = 0;
        this.port.onmessage = (ev) => {
          const msg = ev && ev.data;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'mute') this._core.setMuted(Boolean(msg.muted));
          else if (msg.type === 'reset') this._core.reset();
          else if (msg.type === 'stop') {
            this._stopped = true;
            this._core.reset();
          }
        };
      }

      process(inputs) {
        if (this._stopped) return false;
        const input = inputs && inputs[0];
        const ch0 = input && input[0];
        if (!ch0 || ch0.length === 0) return true;
        this._core.processBlock(
          ch0,
          (frame) => {
            this.port.postMessage(
              { type: 'frame', capturedAt: currentTime, pcm: frame.pcm, rms: frame.rms, samples: frame.samples, sampleRate: frame.sampleRate },
              [frame.pcm],
            );
            this._meterCount += 1;
            if (this._meterCount >= METER_INTERVAL_FRAMES) {
              this._meterCount = 0;
              this.port.postMessage({ type: 'rms', rms: frame.rms });
            }
          },
          (rms) => {
            this.port.postMessage({ type: 'rms', rms: 0, rawRms: rms });
          },
        );
        return true;
      }
    }

    registerProcessor('wbs-pcm-capture', WbsPcmCaptureProcessor);
  }
})();

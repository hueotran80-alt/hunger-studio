/**
 * Track 4.8A Audio DSP (real pcm-worklet.js via vm), PcmPlaybackQueue, VoiceAudioPipeline,
 * and Real Cloudflare Worker Miniflare Parity for POST /api/ai/realtime/session.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { build as esbuild } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { ROOT } from './track4/test_helpers.mjs';
import {
  decodePcm16LeToFloat32,
  encodeBytesToBase64,
  decodeBase64ToBytes,
  PcmPlaybackQueue,
  VoiceAudioPipeline,
} from '../js/ai/voice/audio-io.js';

function loadWorkletCore(inputRate) {
  const code = fs.readFileSync(path.join(ROOT, 'js/ai/voice/pcm-worklet.js'), 'utf8');
  const ctx = vm.createContext({ Float32Array, Int16Array, Math, Number });
  vm.runInContext(code, ctx);
  assert.equal(typeof ctx.__wbsCreatePcmResamplerCore, 'function', 'pcm-worklet.js must expose core factory for deterministic DSP test');
  return ctx.__wbsCreatePcmResamplerCore(inputRate, 16000, 320);
}

function estimateZeroCrossingFreqHz(samples, sampleRate) {
  let crossings = 0;
  for (let i = 1; i < samples.length; i += 1) {
    if ((samples[i - 1] < 0 && samples[i] >= 0) || (samples[i - 1] >= 0 && samples[i] < 0)) crossings += 1;
  }
  return (crossings / 2) * (sampleRate / samples.length);
}

function makeFakeAudioContext(sampleRate = 24000) {
  let time = 0;
  const sources = [];
  let closed = false;
  return {
    sampleRate,
    get state() { return closed ? 'closed' : 'running'; },
    get currentTime() { return time; },
    set currentTime(v) { time = v; },
    destination: { kind: 'dest' },
    sources,
    resume: async () => {},
    close: async () => { closed = true; },
    audioWorklet: { addModule: async () => {} },
    createMediaStreamSource: () => ({ connect: () => {}, disconnect: () => {} }),
    createBuffer: (ch, len, rate) => {
      const data = new Float32Array(len);
      return { numberOfChannels: ch, length: len, sampleRate: rate, getChannelData: () => data };
    },
    createBufferSource: () => {
      const src = {
        buffer: null,
        onended: null,
        stopped: false,
        disconnected: false,
        startedAt: null,
        connect: () => {},
        disconnect: () => { src.disconnected = true; },
        start: (t) => { src.startedAt = t; },
        stop: () => { src.stopped = true; },
      };
      sources.push(src);
      return src;
    },
  };
}

function makePcm16Sine(sampleRate, freqHz, durationSec, amp = 0.5) {
  const n = Math.round(sampleRate * durationSec);
  const buf = new Int16Array(n);
  for (let i = 0; i < n; i += 1) {
    buf[i] = Math.round(amp * 32767 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
  }
  return new Uint8Array(buf.buffer);
}

// 1. Real pcm-worklet.js deterministic resampling @ 44.1 kHz & 48 kHz with varied block sizes
for (const inRate of [44100, 48000]) {
  const core = loadWorkletCore(inRate);
  const blocks = inRate === 44100 ? [73, 128, 256, 319, 512] : [128, 192, 256, 1024];
  const totalIn = inRate; // exactly 1.0 s
  const frames = [];
  let idx = 0;
  let bIdx = 0;
  while (idx < totalIn) {
    const len = Math.min(blocks[bIdx % blocks.length], totalIn - idx);
    bIdx += 1;
    const block = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      block[i] = 0.6 * Math.sin((2 * Math.PI * 440 * (idx + i)) / inRate);
    }
    core.processBlock(block, (f) => frames.push(f));
    idx += len;
  }
  assert.ok(frames.length >= 49 && frames.length <= 50, `${inRate} Hz must yield ~50 frames (20ms), got ${frames.length}`);
  const merged = new Float32Array(frames.length * 320);
  for (let i = 0; i < frames.length; i += 1) {
    assert.equal(frames[i].sampleRate, 16000);
    assert.equal(frames[i].samples, 320);
    assert.equal(frames[i].pcm.byteLength, 640);
    merged.set(decodePcm16LeToFloat32(frames[i].pcm), i * 320);
  }
  // Skip first 40ms transient from Butterworth startup when checking frequency & amplitude
  const steady = merged.subarray(640);
  const estFreq = estimateZeroCrossingFreqHz(steady, 16000);
  assert.ok(Math.abs(estFreq - 440) < 4, `${inRate} Hz resampled sine expected ~440Hz, got ${estFreq.toFixed(2)}Hz`);

  // Verify phase continuity across block boundaries (no discontinuity spikes)
  let maxStep = 0;
  for (let i = 1; i < steady.length; i += 1) {
    const d = Math.abs(steady[i] - steady[i - 1]);
    if (d > maxStep) maxStep = d;
  }
  assert.ok(maxStep < 0.25, `${inRate} Hz phase discontinuity spike detected: maxStep=${maxStep.toFixed(3)}`);

  // Verify anti-aliasing attenuates 12 kHz tone strongly at 16 kHz output
  const aaCore = loadWorkletCore(inRate);
  const aaFrames = [];
  for (let off = 0; off < inRate; off += 256) {
    const n = Math.min(256, inRate - off);
    const blk = new Float32Array(n);
    for (let i = 0; i < n; i += 1) blk[i] = 0.6 * Math.sin((2 * Math.PI * 12000 * (off + i)) / inRate);
    aaCore.processBlock(blk, (f) => aaFrames.push(f));
  }
  const tailRms = aaFrames.slice(-10).reduce((s, f) => s + f.rms, 0) / 10;
  assert.ok(tailRms < 0.08, `${inRate} Hz anti-alias must strongly attenuate 12 kHz tone, got RMS=${tailRms.toFixed(4)}`);

  // Verify mute emits zero frames
  const muteFrames = [];
  core.setMuted(true);
  core.processBlock(new Float32Array(512).fill(0.5), (f) => muteFrames.push(f));
  assert.equal(muteFrames.length, 0, 'Muted worklet must emit 0 PCM frames');
}
console.log('PASS  AudioWorklet DSP resampling (44.1/48 kHz, varied blocks, 440 Hz, anti-alias, mute)');

// 2. Base64 + PCM16 round-trip & PcmPlaybackQueue (drift, backpressure, flush, stale epoch)
{
  const raw = makePcm16Sine(24000, 520, 0.05, 0.5);
  const b64 = encodeBytesToBase64(raw);
  assert.deepEqual(decodeBase64ToBytes(b64), raw);

  const ctx = makeFakeAudioContext(24000);
  const queue = new PcmPlaybackQueue(ctx, { sampleRate: 24000, maxQueueSeconds: 0.5, maxAheadSeconds: 0.4 });
  const r1 = queue.enqueuePcm16(makePcm16Sine(24000, 440, 0.1), { epoch: queue.epoch });
  const r2 = queue.enqueuePcm16(makePcm16Sine(24000, 440, 0.1), { epoch: queue.epoch });
  assert.equal(r1.accepted, true);
  assert.equal(r2.accepted, true);
  assert.ok(Math.abs((r2.startAt - r1.startAt) - 0.1) < 1e-6, 'Contiguous playback scheduling must match duration');

  // Fill beyond ahead cap / backpressure
  for (let i = 0; i < 6; i += 1) queue.enqueuePcm16(makePcm16Sine(24000, 440, 0.1), { epoch: queue.epoch });
  assert.ok(queue.droppedChunkCount >= 1, 'Bounded queue must enforce backpressure / ahead cap');

  const oldEpoch = queue.epoch;
  const flushed = queue.flush();
  assert.ok(flushed.stoppedSources >= 2);
  assert.equal(queue.activeSourceCount, 0);
  assert.ok(ctx.sources.every((s) => s.stopped && s.disconnected), 'Flush must stop and disconnect every active AudioBufferSourceNode');

  const stale = queue.enqueuePcm16(makePcm16Sine(24000, 440, 0.1), { epoch: oldEpoch });
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'stale_epoch');

  queue.dispose();
  assert.equal(queue.enqueuePcm16(raw).accepted, false);
}
console.log('PASS  PcmPlaybackQueue (contiguous scheduling, backpressure, flush, stale epoch)');

// 3. VoiceAudioPipeline: late mic permission grant + 20 open/close cleanup cycles
{
  let resolveLate;
  const lateTrack = { readyState: 'live', enabled: true, stopped: false, label: 'Fake', stop() { this.stopped = true; this.readyState = 'ended'; }, addEventListener() {}, removeEventListener() {} };
  const latePipe = new VoiceAudioPipeline({
    mediaDevices: { getUserMedia: () => new Promise((r) => { resolveLate = r; }) },
    audioContextFactory: (o) => makeFakeAudioContext(o.sampleRate || 48000),
    workletNodeFactory: () => ({ port: { postMessage() {}, onmessage: null }, disconnect() {} }),
  });
  const startPromise = latePipe.start();
  latePipe.dispose();
  resolveLate({ getTracks: () => [lateTrack], getAudioTracks: () => [lateTrack] });
  const lateRes = await startPromise;
  assert.equal(lateRes.ok, false);
  assert.equal(lateRes.aborted, true);
  assert.equal(lateTrack.stopped, true, 'Late granted mic track must be stopped immediately after dispose');

  const liveTracks = [];
  for (let i = 0; i < 20; i += 1) {
    const tr = { readyState: 'live', enabled: true, stopped: false, label: `Mic${i}`, stop() { this.stopped = true; this.readyState = 'ended'; }, addEventListener() {}, removeEventListener() {} };
    liveTracks.push(tr);
    const pipe = new VoiceAudioPipeline({
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [tr], getAudioTracks: () => [tr] }) },
      audioContextFactory: (o) => makeFakeAudioContext(o.sampleRate || 48000),
      workletNodeFactory: () => ({ port: { postMessage() {}, onmessage: null }, disconnect() {} }),
    });
    const res = await pipe.start();
    assert.equal(res.ok, true);
    assert.equal(pipe.activeMicTrackCount, 1);
    pipe.dispose();
    assert.equal(pipe.activeMicTrackCount, 0);
  }
  assert.ok(liveTracks.every((t) => t.stopped), 'All 20 open/close cycles must stop every mic track');
}
console.log('PASS  VoiceAudioPipeline (late grant cleanup + 20 open/close cycles)');

// 4. Real Cloudflare Worker Miniflare parity for POST /api/ai/realtime/session
{
  const byok = 'AIzaSyEdgeWorkerParitySecret_123456';
  let upstreamMode = 'ok';
  const bundled = await esbuild({
    entryPoints: [path.join(ROOT, 'cloudflare/worker.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    external: ['cloudflare:*'],
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    compatibilityDate: '2026-11-26',
    script: bundled.outputFiles[0].text,
    durableObjects: { BRIDGE_HUB: { className: 'StudioBridgeHub', useSQLite: true } },
    bindings: { STUDIO_BRIDGE_TOKEN: 'tok_48a_edge', STUDIO_ENV: 'staging', GEMINI_API_KEY: 'AIzaManagedEdgeShouldNeverBeUsed' },
    async outboundService(req) {
      assert.equal(req.url, 'https://generativelanguage.googleapis.com/v1beta/auth_tokens');
      assert.equal(req.headers.get('x-goog-api-key'), byok);
      const payload = await req.json();
      assert.equal(payload.uses, 1);
      assert.equal(payload.bidiGenerateContentSetup.model, 'models/gemini-4-live');
      assert.equal(payload.fieldMask, 'model,generationConfig.responseModalities');
      assert.ok(!JSON.stringify(payload).includes(byok));
      if (upstreamMode === 'redirect') return new Response(null, { status: 302, headers: { Location: 'https://evil.example' } });
      if (upstreamMode === 'malformed') return new Response('not-json', { status: 200 });
      if (upstreamMode === 'wrongType') return new Response(JSON.stringify({ name: 'not-an-ephemeral-token' }));
      if (upstreamMode === 'echo') return new Response(JSON.stringify({ name: byok }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (upstreamMode === '401') return new Response(JSON.stringify({ error: { code: 'invalid_api_key', message: `bad ${byok}` } }), { status: 401 });
      if (upstreamMode === '429') return new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: `slow ${byok}` } }), { status: 429 });
      return new Response(JSON.stringify({ name: 'auth_tokens/edge_ephem_001', expireTime: '2026-12-21T20:00:00Z' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  }));
  try {
    const base = (await mf.ready).href.replace(/\/$/, '');

    // /api/tts stays 204
    const tts = await fetch(`${base}/api/tts?text=hi`);
    assert.equal(tts.status, 204);

    // GET -> 405 no-store
    const r405 = await fetch(`${base}/api/ai/realtime/session`);
    assert.equal(r405.status, 405);
    assert.equal(r405.headers.get('cache-control'), 'no-store');

    // Valid BYOK -> 200 ephemeralToken, 0 credits, no raw key
    const okRes = await fetch(`${base}/api/ai/realtime/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': byok },
      body: JSON.stringify({ provider: 'gemini', authMode: 'byok', model: 'gemini-4-live', lang: 'vi-VN', voice: 'Kore' }),
    });
    const okText = await okRes.text();
    assert.equal(okRes.status, 200, okText);
    assert.equal(okRes.headers.get('cache-control'), 'no-store');
    assert.equal(okText.includes(byok), false, 'Edge response must never leak raw BYOK key');
    const okJson = JSON.parse(okText);
    assert.equal(okJson.ephemeralToken, 'auth_tokens/edge_ephem_001');
    assert.equal(okJson.billedCredits, 0);

    // Validation rejections
    for (const [body, headers, code] of [
      [{ provider: 'gemini', authMode: 'managed' }, {}, 'E_BYOK_REQUIRED'],
      [{ provider: 'gemini', authMode: 'byok' }, {}, 'E_BYOK_KEY_MISSING'],
      [{ provider: 'openai', authMode: 'byok' }, { 'X-AI-Provider-Key': byok }, 'E_PROVIDER_UNSUPPORTED'],
      [{ provider: 'gemini', authMode: 'byok', voice: byok }, { 'X-AI-Provider-Key': byok }, 'E_INVALID_ARG'],
      [{ provider: 'gemini', authMode: 'byok', model: 'bad-model' }, { 'X-AI-Provider-Key': byok }, 'E_INVALID_MODEL'],
      [{ provider: 'gemini', authMode: 'byok', endpoint: 'https://evil.example' }, { 'X-AI-Provider-Key': byok }, 'E_ENDPOINT_OVERRIDE_FORBIDDEN'],
    ]) {
      const rr = await fetch(`${base}/api/ai/realtime/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      assert.equal(rr.status, 400);
      assert.equal(rr.headers.get('cache-control'), 'no-store');
      const rejection = await rr.json();
      assert.ok(!JSON.stringify(rejection).includes(byok));
      assert.equal(rejection.error.code, code);
    }

    // Upstream errors
    for (const [mode, expStatus] of [['redirect', 502], ['malformed', 502], ['echo', 502], ['wrongType', 502], ['401', 401], ['429', 429]]) {
      upstreamMode = mode;
      const rr = await fetch(`${base}/api/ai/realtime/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': byok },
        body: JSON.stringify({ provider: 'gemini', authMode: 'byok' }),
      });
      const txt = await rr.text();
      assert.equal(rr.status, expStatus, `${mode}: expected ${expStatus} got ${rr.status} (${txt})`);
      assert.equal(txt.includes(byok), false, `${mode}: leaked BYOK key`);
    }
  } finally {
    await mf.dispose();
  }
}
console.log('PASS  Cloudflare Worker Miniflare parity (/api/ai/realtime/session + /api/tts 204)');

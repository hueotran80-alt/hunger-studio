/**
 * @file wf-scheduler.js
 * @description Adaptive <150 ms GPU Command-Packet Scheduler for WebGPU Wavefront Cycles X.
 * Prevents Windows WDDM TDR timeouts (2 s watchdog) and browser UI stalls on heavy scenes
 * or integrated GPUs by dynamically budgeting samples-per-submit and tiles-per-submit based
 * on measured `onSubmittedWorkDone()` GPU execution times.
 */

export const DEFAULT_TARGET_SUBMIT_MS = 115;
export const MAX_SUBMIT_MS = 150;

/**
 * Estimates a conservative initial batch size `(samplesPerBatch, tilesPerSubmit)` before
 * any GPU timing telemetry is available for the current frame.
 */
export function planInitialBatch({
  pixelCount = 0,
  waveCap = 131072,
  samples = 16,
  samplesPerChunk = 8,
  maxBounces = 5,
  gpuTier = '',
  restirDiActive = false,
  triCount = 0,
} = {}) {
  const nPix = Math.max(1, Number(pixelCount) | 0);
  const cap = Math.max(1, Number(waveCap) | 0);
  const totalTiles = Math.max(1, Math.ceil(nPix / cap));
  const maxSpp = Math.max(1, Math.min(64, Math.round(Number(samplesPerChunk) || 8)));
  const totalSpp = Math.max(1, Math.round(Number(samples) || 1));
  const mb = Math.max(1, Math.round(Number(maxBounces) || 1));
  const isIntegrated = gpuTier === 'integrated' || gpuTier === 'software' || !gpuTier;

  // Rough cost proxy in megasample-bounces per sample across the whole frame
  const workPerSample = (nPix / 1_000_000) * Math.max(1, mb) * (restirDiActive ? 1.5 : 1.0) * (triCount > 100_000 ? 1.6 : 1.0);
  const safeBudget = isIntegrated ? 0.65 : 2.5;

  let samplesPerBatch = Math.min(totalSpp, maxSpp);
  if (workPerSample > 0.05) {
    samplesPerBatch = Math.max(1, Math.min(samplesPerBatch, Math.floor(safeBudget / workPerSample) || 1));
  }
  if (isIntegrated && nPix >= 500_000) {
    samplesPerBatch = 1;
  }

  let tilesPerSubmit = totalTiles;
  if (totalTiles > 1) {
    const tilesCap = isIntegrated ? (restirDiActive ? 2 : 3) : 6;
    tilesPerSubmit = Math.max(1, Math.min(totalTiles, tilesCap));
  }

  return { samplesPerBatch, tilesPerSubmit, totalTiles };
}

/**
 * Adjusts the next batch count dynamically toward `targetMs` (strictly below `maxSubmitMs = 150 ms`).
 */
export function computeNextBatchSize({
  prevBatch = 1,
  elapsedMs = 0,
  targetMs = DEFAULT_TARGET_SUBMIT_MS,
  maxSubmitMs = MAX_SUBMIT_MS,
  minLimit = 1,
  maxLimit = 8,
} = {}) {
  const cur = Math.max(minLimit, Math.min(maxLimit, Math.round(Number(prevBatch) || 1)));
  const dt = Number(elapsedMs);
  if (!Number.isFinite(dt) || dt <= 0) return cur;

  const target = Math.max(10, Math.min(maxSubmitMs - 10, Number(targetMs) || DEFAULT_TARGET_SUBMIT_MS));
  const perUnit = dt / cur;

  // Immediate step-down if we approached or exceeded the 150 ms budget
  if (dt >= maxSubmitMs * 0.88) {
    const safe = Math.floor(target / Math.max(perUnit, 1e-3));
    return Math.max(minLimit, Math.min(cur - 1 || minLimit, safe));
  }
  // Smooth step-up when well under budget (< 55% of target)
  if (dt < target * 0.55 && cur < maxLimit) {
    const ideal = Math.floor(target / Math.max(perUnit, 1e-3));
    const stepUp = Math.min(maxLimit, Math.max(cur + 1, Math.min(cur * 2, ideal)));
    return Math.max(minLimit, stepUp);
  }
  return cur;
}

/**
 * Stateful per-frame Wavefront command-packet scheduler tracking measured GPU submit durations
 * and dynamically pacing both sample batches and multi-tile submissions under 150 ms.
 */
export class WavefrontScheduler {
  constructor(opts = {}) {
    this.targetSubmitMs = Math.max(20, Math.min(MAX_SUBMIT_MS - 10, Number(opts.targetSubmitMs) || DEFAULT_TARGET_SUBMIT_MS));
    this.maxSubmitMs = Math.max(this.targetSubmitMs + 10, Number(opts.maxSubmitMs) || MAX_SUBMIT_MS);
    this.maxSamplesPerChunk = Math.max(1, Math.min(64, Math.round(Number(opts.samplesPerChunk) || 8)));

    const init = planInitialBatch(opts);
    this.samplesPerBatch = init.samplesPerBatch;
    this.tilesPerSubmit = init.tilesPerSubmit;
    this.totalTiles = init.totalTiles;

    this.emaMsPerSample = null;
    this.emaMsPerTile = null;
    this.submits = 0;
    this.totalMs = 0;
    this.maxMeasuredMs = 0;
    this.lastMeasuredMs = 0;
    this.overBudgetSubmits = 0;
  }

  nextSampleBatchCount(samplesRemaining) {
    const rem = Math.max(1, samplesRemaining | 0);
    if (this.emaMsPerSample && this.emaMsPerSample > 0) {
      const fit = Math.max(1, Math.floor(this.targetSubmitMs / this.emaMsPerSample));
      return Math.max(1, Math.min(rem, this.maxSamplesPerChunk, this.samplesPerBatch, fit));
    }
    return Math.max(1, Math.min(rem, this.maxSamplesPerChunk, this.samplesPerBatch));
  }

  nextTileBatchCount(tilesRemaining) {
    const rem = Math.max(1, tilesRemaining | 0);
    if (this.emaMsPerTile && this.emaMsPerTile > 0) {
      const fit = Math.max(1, Math.floor(this.targetSubmitMs / this.emaMsPerTile));
      return Math.max(1, Math.min(rem, this.tilesPerSubmit, fit));
    }
    return Math.max(1, Math.min(rem, this.tilesPerSubmit));
  }

  recordSampleBatch(sampleCount, elapsedMs) {
    const count = Math.max(1, sampleCount | 0);
    const dt = Math.max(0, Number(elapsedMs) || 0);
    this._recordCommon(dt);
    const perSample = dt / count;
    this.emaMsPerSample = this.emaMsPerSample == null ? perSample : (this.emaMsPerSample * 0.6 + perSample * 0.4);
    this.samplesPerBatch = computeNextBatchSize({
      prevBatch: count,
      elapsedMs: dt,
      targetMs: this.targetSubmitMs,
      maxSubmitMs: this.maxSubmitMs,
      minLimit: 1,
      maxLimit: this.maxSamplesPerChunk,
    });
  }

  recordTileBatch(tileCount, elapsedMs) {
    const count = Math.max(1, tileCount | 0);
    const dt = Math.max(0, Number(elapsedMs) || 0);
    this._recordCommon(dt);
    const perTile = dt / count;
    this.emaMsPerTile = this.emaMsPerTile == null ? perTile : (this.emaMsPerTile * 0.6 + perTile * 0.4);
    this.tilesPerSubmit = computeNextBatchSize({
      prevBatch: count,
      elapsedMs: dt,
      targetMs: this.targetSubmitMs,
      maxSubmitMs: this.maxSubmitMs,
      minLimit: 1,
      maxLimit: this.totalTiles,
    });
  }

  _recordCommon(dt) {
    this.submits += 1;
    this.totalMs += dt;
    this.lastMeasuredMs = dt;
    if (dt > this.maxMeasuredMs) this.maxMeasuredMs = dt;
    if (dt > this.maxSubmitMs) this.overBudgetSubmits += 1;
  }

  getStats() {
    return {
      submits: this.submits,
      totalMs: Number(this.totalMs.toFixed(2)),
      maxSubmitMs: Number(this.maxMeasuredMs.toFixed(2)),
      avgSubmitMs: this.submits > 0 ? Number((this.totalMs / this.submits).toFixed(2)) : 0,
      lastSubmitMs: Number(this.lastMeasuredMs.toFixed(2)),
      targetSubmitMs: this.targetSubmitMs,
      maxBudgetMs: this.maxSubmitMs,
      overBudgetSubmits: this.overBudgetSubmits,
    };
  }
}

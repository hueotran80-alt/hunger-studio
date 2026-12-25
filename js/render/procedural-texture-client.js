/**
 * Web Blender Studio - Procedural Texture Client
 * Dispatches procedural texture generation to Web Worker, caches results by seed/options,
 * and converts pixel buffers into mipmapped, anisotropically-filtered THREE.DataTexture
 * maps (diffuse + Sobel normal + roughness) ready for crisp PBR slots at grazing angles.
 * File: js/render/procedural-texture-client.js
 */

import * as THREE from 'three';
import { textureLeaseRegistry } from './texture-lease-registry.js';

const PROCEDURAL_NON_PIXEL_OPTION_KEYS = new Set([
  'signal', 'timeoutMs', 'keepRawBuffers',
  'repeat', 'repeatX', 'repeatY', 'offset', 'offsetX', 'offsetY', 'rotation',
  'tint', 'color', 'clearcoat', 'clearcoatRoughness', 'normalScale', 'bumpScale',
  'roughness', 'metalness', 'ior', 'specularIntensity', 'specularColor',
  'sheen', 'sheenRoughness', 'sheenColor', 'transmission', 'thickness', 'iridescence',
  'emissive', 'emissiveIntensity', 'opacity', 'transparent', 'alphaTest', 'alphaHash',
  'flatShading', 'side', 'materialName', 'slotIndex', 'materialIndex', 'recordHistory',
  'useDiffuseMap', 'useNormalMap', 'useRoughnessMap', 'useBumpMap',
  'anisotropy', 'envMapIntensity', 'aoMapIntensity', 'displacementScale', 'displacementBias',
  'pattern', 'resolution', 'size', 'width', 'height', 'name', 'label', 'type',
]);

export class ProceduralTextureClient {
  /**
   * @param {Object} [options]
   * @param {string} [options.workerUrl]
   * @param {number} [options.maxAnisotropy=16]
   */
  constructor(options = {}) {
    this.workerUrl = options.workerUrl || null;
    this.maxAnisotropy = Math.max(1, Math.min(16, Number(options.maxAnisotropy) || 16));
    this.maxCacheEntries = Math.max(4, Math.min(64, Number(options.maxCacheEntries) || 24));
    this.maxCacheBytes = Math.max(16 * 1024 * 1024, Number(options.maxCacheBytes) || 128 * 1024 * 1024);
    this.cacheBytes = 0;
    this.worker = null;
    this.pending = new Map();
    this.cache = new Map();
    this._nextId = 1;

    this._initWorker();
  }

  _initWorker() {
    if (typeof Worker !== 'undefined') {
      try {
        this.worker = this.workerUrl
          ? new Worker(this.workerUrl, { type: 'module' })
          : new Worker(new URL('./procedural-texture-worker.js', import.meta.url), { type: 'module' });
        this.worker.onmessage = (e) => {
          const { id, width, height, rgbaBuffer, normalBuffer, roughnessBuffer, isHdri, format, error } = e.data || {};
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);

          if (error) {
            entry.reject(new Error(error));
            return;
          }

          if (isHdri) {
            const rgba = format === 'float' ? new Float32Array(rgbaBuffer) : new Uint16Array(rgbaBuffer);
            entry.resolve({ width, height, rgba, isHdri: true, format: format || 'half-float' });
            return;
          }

          const rgba = new Uint8ClampedArray(rgbaBuffer);
          const normals = new Uint8ClampedArray(normalBuffer);
          const roughness = roughnessBuffer ? new Uint8ClampedArray(roughnessBuffer) : null;
          entry.resolve({ width, height, rgba, normals, roughness });
        };

        this.worker.onerror = (err) => {
          console.warn('[ProceduralTextureClient] Worker error; rejecting pending requests cleanly without main-thread freeze:', err?.message || err);
          const workerErr = new Error(`Procedural texture Worker error: ${err?.message || 'worker crashed'}`);
          try { this.worker?.terminate?.(); } catch (_) {}
          this.worker = null;
          for (const [id, entry] of [...this.pending.entries()]) {
            this.pending.delete(id);
            try { entry.reject(workerErr); } catch (_) {}
          }
        };
      } catch (err) {
        console.warn('[ProceduralTextureClient] Failed to initialize worker, fallback to in-thread:', err);
        this.worker = null;
      }
    }
  }

  getCacheKey(type, width, height, options = {}) {
    // Strip ONLY known non-pixel caller/material options so EVERY generator pixel parameter
    // (including rainStreaks, streakFrequency, microGrain, frameWidth, paneColor1/2, etc.,
    // and any future generator options) is preserved and never collides in cache.
    const normalized = {
      seed: 42,
      bumpIntensity: 1.5,
    };
    if (options && typeof options === 'object') {
      for (const [k, v] of Object.entries(options)) {
        if (v === undefined || typeof v === 'function') continue;
        if (PROCEDURAL_NON_PIXEL_OPTION_KEYS.has(k)) continue;
        normalized[k] = v;
      }
    }
    const encodeVal = (v) => {
      if (v === undefined) return '"__undef__"';
      if (typeof v === 'number') {
        if (Number.isNaN(v)) return '"__NaN__"';
        if (v === Infinity) return '"__Inf__"';
        if (v === -Infinity) return '"__-Inf__"';
      }
      return JSON.stringify(v, (_, inner) => {
        if (typeof inner === 'number') {
          if (Number.isNaN(inner)) return '__NaN__';
          if (inner === Infinity) return '__Inf__';
          if (inner === -Infinity) return '__-Inf__';
        }
        return inner;
      });
    };
    const sorted = Object.keys(normalized)
      .sort()
      .map((k) => `${k}=${encodeVal(normalized[k])}`)
      .join('&');
    return `${String(type).toLowerCase()}_${width}x${height}_${sorted}`;
  }

  _recycleWorker() {
    if (this.worker) {
      try { this.worker.terminate?.(); } catch (_) {}
      this.worker = null;
    }
    this._initWorker();
  }

  _storeCacheEntry(cacheKey, cachedEntry) {
    const estimatedBytes = cachedEntry?.estimatedBytes || 0;
    if (this.cache.has(cacheKey)) {
      const prev = this.cache.get(cacheKey);
      this.cacheBytes = Math.max(0, this.cacheBytes - (prev?.estimatedBytes || 0));
      textureLeaseRegistry.unregisterCacheEntry(prev);
      this.cache.delete(cacheKey);
    }

    while (this.cache.size >= this.maxCacheEntries || (this.cacheBytes + estimatedBytes > this.maxCacheBytes && this.cache.size > 0)) {
      let evictedKey = null;
      for (const [k, entry] of this.cache.entries()) {
        if ((entry.leases || 0) <= 0) {
          evictedKey = k;
          break;
        }
      }
      if (!evictedKey) break;
      const oldest = this.cache.get(evictedKey);
      if (oldest) {
        this.cacheBytes = Math.max(0, this.cacheBytes - (oldest.estimatedBytes || 0));
        textureLeaseRegistry.unregisterCacheEntry(oldest);
        oldest.diffuseTexture?.dispose?.();
        oldest.normalTexture?.dispose?.();
        oldest.roughnessTexture?.dispose?.();
      }
      this.cache.delete(evictedKey);
    }
    textureLeaseRegistry.registerCacheEntry(cachedEntry);
    this.cache.set(cacheKey, cachedEntry);
    this.cacheBytes += estimatedBytes;
    return cachedEntry;
  }

  _configureMipmappedDataTexture(tex, isSrgb = false) {
    tex.flipY = true;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = this.maxAnisotropy;
    if (isSrgb && THREE.SRGBColorSpace) {
      tex.colorSpace = THREE.SRGBColorSpace;
    }
    tex.needsUpdate = true;
    return tex;
  }

  _buildBufferTexture(rgba, width, height, isSrgb = false) {
    const bytes = rgba instanceof Uint8Array
      ? rgba
      : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    return this._configureMipmappedDataTexture(
      new THREE.DataTexture(bytes, width, height, THREE.RGBAFormat, THREE.UnsignedByteType),
      isSrgb
    );
  }

  /**
   * Generates procedural PBR maps asynchronously.
   * @param {string} type 'noise' | 'voronoi' | 'brushed' | 'carbon' | 'ashlar_stone' | 'stucco_plaster' | 'roof_slates' | 'wood_grain' | 'checkered_marble' | 'stained_mosaic'
   * @param {number} width <= 2048
   * @param {number} height <= 2048
   * @param {Object} [options]
   */
  async generateTextureMaps(type, width = 512, height = 512, options = {}) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new Error(`Invalid procedural texture dimensions: ${width}x${height}`);
    }
    if (width > 2048 || height > 2048) {
      throw new Error(`Requested size ${width}x${height} exceeds maximum budget of 2048x2048`);
    }
    const signal = options.signal || null;
    if (signal?.aborted) {
      throw Object.assign(new Error('Procedural texture generation aborted'), { name: 'AbortError' });
    }

    const cacheKey = this.getCacheKey(type, width, height, options);
    if (this.cache.has(cacheKey)) {
      const hit = this.cache.get(cacheKey);
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, hit);
      return hit;
    }

    // Deduplicate concurrent requests for the exact same cacheKey with per-caller AbortSignal isolation.
    // Aborting one caller rejects ONLY that caller; the underlying worker task is aborted ONLY when
    // every coalesced caller has aborted.
    if (!this._inFlight) this._inFlight = new Map();
    const attachCaller = (flight) => {
      flight.activeCallers++;
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, arg) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          fn(arg);
        };
        const onAbort = () => {
          if (settled) return;
          flight.activeCallers = Math.max(0, flight.activeCallers - 1);
          if (flight.activeCallers === 0) {
            flight.internalAbort.abort();
          }
          finish(reject, Object.assign(new Error('Procedural texture generation aborted'), { name: 'AbortError' }));
        };
        if (signal) {
          if (signal.aborted) return onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
        }
        flight.promise.then(
          (val) => finish(resolve, val),
          (err) => finish(reject, err)
        );
      });
    };

    if (this._inFlight.has(cacheKey)) {
      return attachCaller(this._inFlight.get(cacheKey));
    }

    const internalAbort = new AbortController();
    const internalSignal = internalAbort.signal;
    const taskPromise = (async () => {
      let rawData;
      if (this.worker) {
        const id = this._nextId++;
        rawData = await new Promise((resolve, reject) => {
          const pixelScale = Math.max(1, Math.ceil((width * height) / (512 * 512)));
          const defaultTimeoutMs = Math.min(60000, Math.max(8000, pixelScale * 8000));
          const timeoutMs = Math.max(2000, Math.min(60000, Number(options.timeoutMs) || defaultTimeoutMs));
          const cleanup = () => {
            clearTimeout(timer);
            internalSignal.removeEventListener('abort', onAbort);
          };
          const onAbort = () => {
            if (!this.pending.has(id)) return;
            this.pending.delete(id);
            cleanup();
            // Stop aborted work from burning CPU and blocking subsequent requests:
            // if no other jobs are active on this worker, terminate & respawn immediately;
            // otherwise notify the worker to skip the cancelled job if still queued.
            if (this.pending.size === 0 && this.worker) {
              this._recycleWorker();
            } else {
              try { this.worker?.postMessage?.({ cancelId: id }); } catch (_) {}
            }
            reject(Object.assign(new Error('Procedural texture generation aborted'), { name: 'AbortError' }));
          };
          const timer = setTimeout(() => {
            if (!this.pending.has(id)) return;
            const timeoutErr = new Error(`Procedural texture generation timed out after ${timeoutMs}ms (${type} ${width}x${height}).`);
            // Reject this request AND every other orphaned in-flight request on the terminated worker,
            // then respawn a fresh worker so subsequent requests stay off-main-thread.
            const orphaned = [...this.pending.entries()];
            this.pending.clear();
            this._recycleWorker();
            for (const [pid, req] of orphaned) {
              try {
                req.reject(pid === id ? timeoutErr : new Error('Procedural texture Worker terminated after sibling request timeout.'));
              } catch (_) {}
            }
          }, timeoutMs);
          if (internalSignal.aborted) return onAbort();
          internalSignal.addEventListener('abort', onAbort, { once: true });
          const workerOpts = { ...options };
          delete workerOpts.signal; // AbortSignal is not structured-cloneable
          this.pending.set(id, {
            type,
            width,
            height,
            options: workerOpts,
            resolve: (val) => { cleanup(); resolve(val); },
            reject: (err) => { cleanup(); reject(err); },
          });
          try {
            this.worker.postMessage({ id, type, width, height, options: workerOpts });
          } catch (postErr) {
            this.pending.delete(id);
            cleanup();
            reject(postErr);
          }
        });
      } else {
        const { executeProceduralGeneration } = await import('./procedural-texture-worker.js');
        const res = executeProceduralGeneration(type, width, height, options);
        rawData = {
          width: res.width,
          height: res.height,
          rgba: res.rgba,
          normals: res.normals,
          roughness: res.roughness,
          isHdri: Boolean(res.isHdri),
          format: res.format || null,
        };
      }

      if (internalSignal.aborted) {
        throw Object.assign(new Error('Procedural texture generation aborted'), { name: 'AbortError' });
      }

      if (rawData.isHdri) {
        const texType = rawData.format === 'float' ? THREE.FloatType : THREE.HalfFloatType;
        const hdriTex = new THREE.DataTexture(rawData.rgba, rawData.width, rawData.height, THREE.RGBAFormat, texType);
        hdriTex.mapping = THREE.EquirectangularReflectionMapping;
        hdriTex.magFilter = THREE.LinearFilter;
        hdriTex.minFilter = THREE.LinearFilter;
        hdriTex.generateMipmaps = false;
        if (THREE.LinearSRGBColorSpace) hdriTex.colorSpace = THREE.LinearSRGBColorSpace;
        hdriTex.needsUpdate = true;
        const bytesPerTexel = rawData.format === 'float' ? 16 : 8;
        const hdriEntry = {
          width: rawData.width,
          height: rawData.height,
          isHdri: true,
          format: rawData.format || 'half-float',
          rgba: rawData.rgba,
          data: rawData.rgba,
          texture: hdriTex,
          diffuseTexture: hdriTex,
          estimatedBytes: Math.round(rawData.width * rawData.height * bytesPerTexel),
          leases: 0,
        };
        return this._storeCacheEntry(cacheKey, hdriEntry);
      }

      const diffuseTexture = this._buildBufferTexture(rawData.rgba, rawData.width, rawData.height, true);
      const normalTexture = this._buildBufferTexture(rawData.normals, rawData.width, rawData.height, false);
      const roughnessTexture = rawData.roughness
        ? this._buildBufferTexture(rawData.roughness, rawData.width, rawData.height, false)
        : null;

      const retainRawInCache = !diffuseTexture.isCanvasTexture || options.keepRawBuffers === true;
      const mapCount = roughnessTexture ? 3 : 2;
      const estimatedBytes = Math.round(rawData.width * rawData.height * 4 * mapCount * 1.33);
      const cachedEntry = {
        diffuseTexture,
        normalTexture,
        roughnessTexture,
        rgba: retainRawInCache ? rawData.rgba : null,
        normals: retainRawInCache ? rawData.normals : null,
        roughness: retainRawInCache ? rawData.roughness : null,
        width: rawData.width,
        height: rawData.height,
        estimatedBytes,
        leases: 0,
      };

      return this._storeCacheEntry(cacheKey, cachedEntry);
    })();

    const flight = { promise: taskPromise, activeCallers: 0, internalAbort };
    this._inFlight.set(cacheKey, flight);
    taskPromise.finally(() => {
      if (this._inFlight.get(cacheKey) === flight) {
        this._inFlight.delete(cacheKey);
      }
    }).catch(() => {});
    return attachCaller(flight);
  }

  acquireLease(entryOrKey) {
    const entry = typeof entryOrKey === 'string' ? this.cache.get(entryOrKey) : entryOrKey;
    if (entry && typeof entry === 'object') {
      entry.leases = (entry.leases || 0) + 1;
      return entry.leases;
    }
    return 0;
  }

  releaseLease(entryOrKey) {
    const entry = typeof entryOrKey === 'string' ? this.cache.get(entryOrKey) : entryOrKey;
    if (entry && typeof entry === 'object') {
      entry.leases = Math.max(0, (entry.leases || 0) - 1);
      return entry.leases;
    }
    return 0;
  }

  clearCache({ force = false, disposeLeased = false } = {}) {
    for (const [k, item] of [...this.cache.entries()]) {
      const hasActiveLeases = (item.leases || 0) > 0;
      if (!force && hasActiveLeases) continue;
      this.cacheBytes = Math.max(0, this.cacheBytes - (item.estimatedBytes || 0));
      this.cache.delete(k);
      if (hasActiveLeases && !disposeLeased) {
        // Protect textures still actively bound to scene materials; release() disposes them when leases hit 0.
        item.detachedFromCache = true;
        continue;
      }
      textureLeaseRegistry.unregisterCacheEntry(item);
      item.diffuseTexture?.dispose?.();
      item.normalTexture?.dispose?.();
      item.roughnessTexture?.dispose?.();
    }
    if (force) {
      this.cache.clear();
      this.cacheBytes = 0;
    }
  }

  dispose() {
    const disposedErr = Object.assign(new Error('ProceduralTextureClient disposed'), { name: 'AbortError' });
    for (const [, req] of this.pending.entries()) {
      try { req.reject?.(disposedErr); } catch (_) {}
    }
    this.pending.clear();
    if (this._inFlight) this._inFlight.clear();
    this.clearCache({ force: true });

    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}

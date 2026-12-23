/**
 * Track 4.10C — Ephemeral Before/After Preview Store (Single Active Pair, Zero DOM).
 *
 * Keeps at most ONE active Before/After Blob URL pair in memory at a time.
 * Distinguishes compressed JPEG transfer/blob bytes vs estimated decoded RGBA bitmap RAM.
 * Immediately calls URL.revokeObjectURL() on replacement, Clear, scene change, or dispose.
 * Never persists raw base64/dataUrl strings into history, storage, logs, or outbound requests.
 */

const DATA_URL_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/i;

function decodeDataUrlToBlob(dataUrl, { BlobCtor = globalThis.Blob, atobFn = globalThis.atob } = {}) {
  const m = DATA_URL_RE.exec(String(dataUrl || '').trim());
  if (!m) return null;
  const mimeType = m[1].toLowerCase();
  const b64 = m[2];
  let bytes;
  if (typeof atobFn === 'function') {
    const bin = atobFn(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  } else if (typeof Buffer !== 'undefined') {
    bytes = new Uint8Array(Buffer.from(b64, 'base64'));
  } else {
    return null;
  }
  const blob = typeof BlobCtor === 'function' ? new BlobCtor([bytes], { type: mimeType }) : { size: bytes.byteLength, type: mimeType };
  return { blob, mimeType, compressedBytes: bytes.byteLength };
}

export function estimateDecodedRgbaBytes(width = 0, height = 0) {
  const w = Math.max(0, Math.floor(Number(width) || 0));
  const h = Math.max(0, Math.floor(Number(height) || 0));
  return w * h * 4;
}

export function createSceneComparisonStore({
  urlApi = globalThis.URL,
  BlobCtor = globalThis.Blob,
  atobFn = globalThis.atob,
} = {}) {
  let active = null;
  let seq = 0;

  const revokeEntry = (entry, reason = 'replaced') => {
    if (!entry || entry.revoked) return;
    entry.revoked = true;
    for (const url of [entry.beforeUrl, entry.afterUrl]) {
      if (url && typeof urlApi?.revokeObjectURL === 'function') {
        try { urlApi.revokeObjectURL(url); } catch (_) { /* ignore */ }
      }
    }
    entry.beforeUrl = null;
    entry.afterUrl = null;
    try { entry.onRevoked?.(reason); } catch (_) { /* ignore */ }
    entry.onRevoked = null;
  };

  return {
    /**
     * Stores ONE active Before/After pair as Blob URLs, immediately revoking any prior pair.
     */
    setActivePair({
      beforeDataUrl,
      afterDataUrl,
      width = 1024,
      height = 1024,
      sceneEpoch = 0,
      onRevoked = null,
    } = {}) {
      if (active) {
        const prev = active;
        active = null;
        revokeEntry(prev, 'replaced');
      }
      if (!beforeDataUrl || !afterDataUrl || typeof urlApi?.createObjectURL !== 'function') {
        return null;
      }
      const b = decodeDataUrlToBlob(beforeDataUrl, { BlobCtor, atobFn });
      const a = decodeDataUrlToBlob(afterDataUrl, { BlobCtor, atobFn });
      if (!b || !a) return null;

      let beforeUrl = null;
      let afterUrl = null;
      try {
        beforeUrl = urlApi.createObjectURL(b.blob);
        afterUrl = urlApi.createObjectURL(a.blob);
      } catch (_) {
        if (beforeUrl && typeof urlApi.revokeObjectURL === 'function') {
          try { urlApi.revokeObjectURL(beforeUrl); } catch (_) {}
        }
        return null;
      }

      const id = `cmp_${++seq}`;
      const entry = {
        id,
        sceneEpoch,
        beforeUrl,
        afterUrl,
        compressedBytes: b.compressedBytes + a.compressedBytes,
        estimatedDecodedRgbaBytes: estimateDecodedRgbaBytes(width, height) * 2,
        width,
        height,
        revoked: false,
        onRevoked: typeof onRevoked === 'function' ? onRevoked : null,
      };
      active = entry;
      return {
        id: entry.id,
        beforeUrl: entry.beforeUrl,
        afterUrl: entry.afterUrl,
        compressedBytes: entry.compressedBytes,
        estimatedDecodedRgbaBytes: entry.estimatedDecodedRgbaBytes,
        setOnRevoked(fn) {
          if (!entry.revoked && typeof fn === 'function') entry.onRevoked = fn;
        },
      };
    },

    revokeAll(reason = 'cleared') {
      if (!active) return 0;
      const cur = active;
      active = null;
      revokeEntry(cur, reason);
      return 1;
    },

    getActiveStats() {
      if (!active || active.revoked) {
        return { activePairs: 0, compressedBytes: 0, estimatedDecodedRgbaBytes: 0, id: null };
      }
      return {
        activePairs: 1,
        compressedBytes: active.compressedBytes,
        estimatedDecodedRgbaBytes: active.estimatedDecodedRgbaBytes,
        id: active.id,
      };
    },
  };
}

// Shared by the Edge boundary, browser bridge, AgentAPI and StudioExporter.
// Do not coerce untrusted input or reflect it into diagnostics.
export function validateExportOptions({
  format = 'glb', compression = 'none', meshoptLevel = 'medium',
  webpQuality = 0.85, maxTextureSize = 1024, lossyDataMaps = false, quiet = false,
} = {}) {
  const invalid = message => { throw Object.assign(new Error(message), { code: 'E_INVALID_ARG' }); };
  if (!['glb', 'gltf', 'obj', 'stl', 'ply', 'json'].includes(format)) invalid('Unsupported export format.');
  if (!['none', 'quantize', 'quantize_webp', 'meshopt', 'meshopt_webp'].includes(compression)) {
    invalid('Unsupported GLB compression mode.');
  }
  if (format !== 'glb' && compression !== 'none') invalid('Compression requires GLB format.');
  if (!['medium', 'high'].includes(meshoptLevel)) invalid('meshoptLevel must be medium or high.');
  if (!Number.isFinite(webpQuality) || webpQuality < 0 || webpQuality > 1) invalid('webpQuality must be between 0 and 1.');
  if (!Number.isInteger(maxTextureSize) || maxTextureSize < 64 || maxTextureSize > 4096) {
    invalid('maxTextureSize must be an integer between 64 and 4096.');
  }
  if (typeof quiet !== 'boolean') invalid('quiet must be a boolean.');
  if (typeof lossyDataMaps !== 'boolean') invalid('lossyDataMaps must be a boolean.');
}

function abortError(timeout) {
  return Object.assign(new Error(timeout ? 'Export deadline exceeded.' : 'Export cancelled.'), {
    name: 'AbortError', code: timeout ? 'E_TIMEOUT' : 'E_CANCELLED',
  });
}

// deadlineAtMs is the host's own absolute deadline, never a remote wall clock.
// Check it even for synchronous work: the timeout task may not have run yet.
export function assertExportActive({ signal, deadlineAtMs } = {}) {
  if (signal?.aborted) {
    throw abortError(signal.reason?.code === 'E_TIMEOUT' || signal.reason?.name === 'TimeoutError');
  }
  if (Number.isFinite(deadlineAtMs) && Date.now() >= deadlineAtMs) throw abortError(true);
}

// Settle the caller immediately, without pretending to stop an in-flight codec.
// The stage still owns any borrowed resources until its real callback/finally.
export async function runExportStage(options, start) {
  assertExportActive(options);
  const { signal, deadlineAtMs } = options;
  if (!signal && !Number.isFinite(deadlineAtMs)) return start();
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (settle, value) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        assertExportActive(options);
        settle(value);
      } catch (err) { reject(err); }
    };
    const onAbort = () => finish(reject, abortError(false));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (Number.isFinite(deadlineAtMs)) {
      timer = setTimeout(() => finish(reject, abortError(true)), Math.max(0, deadlineAtMs - Date.now()));
    }
    try {
      Promise.resolve(start()).then(value => finish(resolve, value), err => finish(reject, err));
    } catch (err) { finish(reject, err); }
  });
}

// Never leak raw parser messages, file paths, or user-controlled abort reasons
// through a public AgentAPI or MCP response.
export function exportFailure(error) {
  const messages = {
    E_INVALID_ARG: 'Invalid export format, compression or options.',
    E_TIMEOUT: 'Export deadline exceeded.',
    E_CANCELLED: 'Export cancelled.',
    E_BUSY: 'An export is already in progress.',
    E_UNSUPPORTED: 'Exporter is unavailable.',
    E_EXPORT: 'Model export failed.',
  };
  const code = typeof error?.code === 'string' && Object.hasOwn(messages, error.code) ? error.code : 'E_EXPORT';
  return { code, message: messages[code] };
}

export function exportBase64(buffer, options) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (!bytes.byteLength) throw new Error('Empty GLB.');
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 8192) {
    assertExportActive(options);
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  assertExportActive(options);
  const content = btoa(binary);
  assertExportActive(options);
  return content;
}

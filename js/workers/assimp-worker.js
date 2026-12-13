/**
 * Lazy-loaded Classic Web Worker for AssimpJS WASM (MIT, 4.05 MB .wasm).
 * Converts multi-file or single-file DCC models (3DS, DAE, LWO, X, IFC, etc.)
 * into binary glTF 2.0 (.glb) ArrayBuffers off the main thread.
 * File: js/workers/assimp-worker.js
 */
let _ajsPromise = null;

function _resolveVendorBase() {
  if (typeof self !== 'undefined' && self.location?.origin && /^https?:\/\//i.test(self.location.origin)) {
    return `${self.location.origin}/vendor/assimpjs`;
  }
  return '../../vendor/assimpjs';
}

function _getAssimp() {
  if (!_ajsPromise) {
    const base = _resolveVendorBase();
    importScripts(`${base}/assimpjs.js`);
    if (typeof self.assimpjs !== 'function') {
      return Promise.reject(new Error('assimpjs global factory did not initialize in Worker'));
    }
    _ajsPromise = self.assimpjs({
      locateFile: (file) => `${base}/${file}`,
    }).catch((err) => {
      _ajsPromise = null;
      throw err;
    });
  }
  return _ajsPromise;
}

self.onmessage = async (event) => {
  const { id, type, files = [], targetFormat = 'glb2' } = event.data || {};
  if (type !== 'convertToGlb') {
    self.postMessage({ id, ok: false, error: `Unknown AssimpJS worker task: ${type}` });
    return;
  }

  let fileList = null;
  let result = null;
  try {
    const ajs = await _getAssimp();
    fileList = new ajs.FileList();
    for (const entry of files) {
      if (!entry?.name || !entry?.data) continue;
      const bytes = entry.data instanceof Uint8Array
        ? entry.data
        : new Uint8Array(entry.data);
      fileList.AddFile(String(entry.name), bytes);
    }

    result = ajs.ConvertFileList(fileList, targetFormat);
    if (!result || !result.IsSuccess() || result.FileCount() === 0) {
      const code = result?.GetErrorCode?.() || 'AssimpJS failed to convert model';
      self.postMessage({ id, ok: false, error: String(code) });
      return;
    }

    const outFile = result.GetFile(0);
    const content = outFile.GetContent();
    const copied = new Uint8Array(content.byteLength);
    copied.set(content);
    const fileName = typeof outFile.GetPath === 'function' ? outFile.GetPath() : 'converted.glb';
    self.postMessage({ id, ok: true, glbBuffer: copied.buffer, fileName }, [copied.buffer]);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  } finally {
    try { result?.delete?.(); } catch (_) { /* ignore */ }
    try { fileList?.delete?.(); } catch (_) { /* ignore */ }
  }
};

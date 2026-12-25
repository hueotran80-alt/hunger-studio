/** Probe only the basic runtime without loading the video analysis pipeline. */
export function supportsBrowserMocap() {
  if (typeof WebAssembly === 'undefined') return false;
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    return !!(canvas.getContext('2d') || canvas.getContext('webgl2'));
  } catch (_) {
    return false;
  }
}

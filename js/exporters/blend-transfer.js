import { getLang } from '../core/i18n.js';
import { loadShell } from '../ui/shell-loader.js';

// All input routes (including a ZIP or a dropped file) reach this boundary.
// Check the optional bridge before reading bytes or constructing a POST.
let pending = false;
export async function requestBlendTransfer(file, { endpoint, signal } = {}) {
  if (typeof document === 'undefined') throw new Error('.blend conversion requires user approval.');
  const vi = getLang() === 'vi';
  if (pending) throw new Error(vi ? 'Đang chờ xác nhận tệp .blend.' : 'A .blend request is pending.');
  const url = new URL(endpoint || '/api/import/blend', location.href);
  if (url.username || url.password || !(url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) {
    throw new Error(vi ? 'Chỉ hỗ trợ HTTPS hoặc máy cục bộ.' : 'Use an HTTPS or loopback conversion server.');
  }
  const unavailable = vi ? 'Máy chủ không hỗ trợ chuyển đổi .blend. Hãy xuất GLB trong Blender rồi nhập vào Studio.'
    : 'No .blend converter is available. Export GLB in Blender and import it here.';
  pending = true;
  let mounted;
  let cancel;
  try {
    const status = new URL(url);
    status.pathname = status.pathname.replace(/\/$/, '') + '/status';
    const response = await fetch(status, { signal, redirect:'error', cache:'no-store' });
    if (!response.ok || (await response.json().catch(() => null))?.available !== true) {
      throw new Error(unavailable);
    }
    const shell = await loadShell();
    signal?.throwIfAborted();
    const label = (file.name || 'scene.blend').replace(/[\u202a-\u202e\u2066-\u2069]/gi, '');
    mounted = shell.mountBlendTransfer(vi, label, url.origin);
    const { dialog } = mounted;
    const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once:true }));
    cancel = () => dialog.close('cancel');
    signal?.addEventListener('abort', cancel, { once:true });
    dialog.showModal();
    await closed;
    signal?.throwIfAborted();
    return dialog.returnValue === 'send' ? url.href : null;
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
    mounted?.dispose();
    pending = false;
  }
}

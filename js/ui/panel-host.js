import { loadShell } from './shell-loader.js';

const styles = {
  addons: new URL('../../css/studio-addons.css?no-inline', import.meta.url),
  cloud: new URL('../../css/cloud-panel.css?no-inline', import.meta.url),
  share: new URL('../../css/share-dialog.css?no-inline', import.meta.url),
  feedback: new URL('../../css/feedback-dialog.css?no-inline', import.meta.url),
  history: new URL('../../css/history-panel.css?no-inline', import.meta.url),
  video: new URL('../../css/video-render.css?no-inline', import.meta.url),
};
const loading = new Map();
const mounted = new WeakMap();
let mountPanel;

function stylesheet(name) {
  if (!styles[name]) return;
  if (!loading.has(name)) {
    loading.set(name, new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = styles[name];
      link.onload = () => resolve();
      link.onerror = () => {
        loading.delete(name);
        link.remove();
        reject(new Error('Could not load ' + name + ' styles'));
      };
      document.head.append(link);
    }));
  }
  return loading.get(name);
}

// Lazy, shared by the application entry points. No React request at startup.
export async function preparePanel(name) {
  const [shell] = await Promise.all([loadShell(), stylesheet(name)]);
  mountPanel = shell.mountPanel;
}

export function showPanel(panel, cancel, name) {
  if (mounted.has(panel)) return;
  if (mountPanel && (!styles[name] || loading.has(name))) {
    mounted.set(panel, mountPanel(panel, cancel));
    return;
  }
  // Synchronous callers (including standalone viewers) can open before React.
  stylesheet(name)?.catch(err => console.error(err));
  const host = document.createElement('dialog');
  host.className = 'studio-host';
  const label = panel.getAttribute('aria-labelledby') || panel.querySelector('[aria-labelledby]')?.getAttribute('aria-labelledby');
  if (label) host.setAttribute('aria-labelledby', label);
  host.oncancel = e => { e.preventDefault(); cancel(); };
  host.onkeydown = e => {
    if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }
  };
  document.body.append(host);
  host.append(panel);
  panel.hidden = false;
  host.showModal();
  mounted.set(panel, () => {
    panel.hidden = true;
    host.close();
    document.body.append(panel);
    host.remove();
  });
}

export function hidePanel(panel) {
  const unmount = mounted.get(panel);
  mounted.delete(panel);
  unmount?.();
  if (panel) panel.hidden = true;
}

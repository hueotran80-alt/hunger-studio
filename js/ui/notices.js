// Status messages must work before React loads, including when a UI import fails.
// Native modal dialogs make everything outside them inert, regardless of z-index.
let viewport;
let observer;
const openDialogs = [];

function syncHost(records = []) {
  for (const { target } of records) {
    if (target.tagName !== 'DIALOG') continue;
    const i = openDialogs.indexOf(target);
    if (i >= 0) openDialogs.splice(i, 1);
    if (target.matches(':modal')) openDialogs.push(target);
  }
  const active = document.activeElement?.closest('dialog:modal');
  const host = active || openDialogs.findLast(d => d.isConnected && d.matches(':modal')) || document.body;
  if (viewport.parentNode !== host) host.append(viewport);
}

export function toast(message, tone = 'info') {
  if (typeof document === 'undefined') return;
  if (!viewport) {
    viewport = document.createElement('div');
    viewport.className = 'studio-notices';
    viewport.setAttribute('aria-live', 'polite');
    openDialogs.push(...document.querySelectorAll('dialog:modal'));
    syncHost();
    observer = new MutationObserver(syncHost);
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'], childList: true });
  }
  const item = document.createElement('div');
  item.className = 'studio-toast';
  item.dataset.tone = tone;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '×';
  close.setAttribute('aria-label', document.documentElement.lang === 'vi' ? 'Đóng' : 'Close');
  item.append(String(message ?? ''), close);
  viewport.append(item);
  const remove = () => {
    clearTimeout(timer);
    item.remove();
    if (viewport && !viewport.childElementCount) {
      observer.disconnect();
      viewport.remove();
      viewport = observer = null;
      openDialogs.length = 0;
    }
  };
  let timer;
  const resume = () => {
    clearTimeout(timer);
    if (!item.matches(':hover,:focus-within')) timer = setTimeout(remove, 4000);
  };
  close.onclick = remove;
  item.onpointerenter = close.onfocus = () => clearTimeout(timer);
  item.onpointerleave = resume;
  close.onblur = resume;
  resume();
  if (viewport.childElementCount > 4) viewport.firstElementChild.querySelector('button').click();
}

import { t } from '../core/i18n.js';

// Native top layer keeps the canvas inert, even during a cold UI chunk load.
export function requestDecision(message, { initial, signal, danger = false } = {}) {
  if (signal?.aborted || typeof document === 'undefined' || document.querySelector('#studio-decision')) return Promise.resolve(null);
  const dialog = document.createElement('dialog');
  dialog.id = 'studio-decision';
  dialog.className = 'studio-sheet';
  dialog.setAttribute('aria-labelledby', 'studio-question');
  dialog.innerHTML = '<form><h2 id="studio-question"></h2><footer><button type="button"></button><button class="studio-primary" type="submit"></button></footer></form>';
  dialog.querySelector('h2').textContent = message;
  const [cancel, accept] = dialog.querySelectorAll('button');
  cancel.textContent = t('shell.cancel');
  accept.textContent = t(danger?'shell.confirm':'shell.save');
  const input = document.createElement('input');
  if (initial !== undefined) {
    input.value = initial;
    input.required = true;
    input.setAttribute('aria-labelledby','studio-question');
    dialog.querySelector('footer').before(input);
  }
  return new Promise(resolve => {
    let settled = false;
    const abort = () => finish(null);
    function finish(result) {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      dialog.close();
      dialog.remove();
      resolve(signal?.aborted ? null : result);
    }
    cancel.onclick = abort;
    dialog.oncancel = abort;
    dialog.onclose = abort;
    // A page script cannot approve a destructive action by clicking the button.
    let trusted = false;
    accept.addEventListener('click', e => {
      trusted = e.isTrusted && (!input.required || !!input.value.trim());
    });
    input.oninvalid = () => { trusted = false; };
    dialog.querySelector('form').onsubmit = e => {
      e.preventDefault();
      const approved = trusted;
      trusted = false;
      if (danger && !approved) return;
      if (initial === undefined) finish(true);
      else if (input.value.trim()) finish(input.value.trim());
    };
    signal?.addEventListener('abort', abort, {once:true});
    document.body.append(dialog);
    dialog.showModal();
    if (initial !== undefined) { input.focus(); input.select(); }
    else cancel.focus();
  });
}

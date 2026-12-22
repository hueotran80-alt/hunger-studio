// A picker belongs to one open composer. A send also belongs to the current
// coordinator generation, so removing the UI revokes permission to write to WSS.
export function createVoiceShareComposer(bar, handlers) {
  const q = (suffix) => bar.querySelector('#copilot-lv-share' + (suffix ? '-' + suffix : ''));
  const toggle = q(), box = q('box'), status = q('status'), note = q('note');
  const thumb = q('thumb'), file = q('file'), select = q('source');
  const sources = [...box.querySelectorAll('[data-share-src]')];
  let snap, draft, closeEditor, zoom, fileTicket, unsubscribe;
  let version = 0, picking = false, sending = false;

  function message(text = '', error = false) {
    status.hidden = !text;
    status.textContent = text;
    status.classList.toggle('err', error);
  }
  function sync() {
    const busy = picking || sending || snap?.sharingImage;
    for (const el of [...sources, select, note, q('annotate')]) el.disabled = !!busy;
    q('send').disabled = q('ask').disabled = busy || !draft || !snap?.canShareImage;
    const label = note.value.trim() || snap?.muted ? 'Gửi và hỏi' : 'Gửi 1 lần';
    if (q('send').textContent !== label) q('send').textContent = label;
    q('ask').hidden = !!note.value.trim() || !!snap?.muted;
  }
  function clearImage() {
    unsubscribe?.();
    unsubscribe = null;
    draft = null;
    closeEditor?.();
    closeEditor = null;
    zoom?.close();
    zoom?.remove();
    zoom = null;
    thumb.removeAttribute('src');
    q('meta').textContent = '';
    q('preview').hidden = q('actions').hidden = true;
  }
  function reset(cancel) {
    version++;
    picking = sending = false;
    fileTicket = null;
    box.hidden = true;
    clearImage();
    file.value = note.value = '';
    select.hidden = true;
    select.replaceChildren();
    select.onchange = null;
    message();
    if (cancel) handlers.onCancelVoiceShare();
  }
  function closeShareComposer() { reset(true); }
  function validateShareSource() {
    if (draft?.isSourceCurrent && !draft.isSourceCurrent()) {
      closeShareComposer();
      message('Ảnh nguồn đã thay đổi. Hãy chọn lại ảnh.', true);
    }
  }
  function preview(next) {
    draft = next;
    const { item } = draft;
    thumb.src = item.dataUrl;
    const kb = Math.max(1, Math.round(item.size / 1024));
    const count = item.annotationSummary?.count || 0;
    q('meta').textContent = item.width + '×' + item.height + ' · ' + kb + ' KB' + (count ? ' · ' + count + ' chú thích' : '');
    q('preview').hidden = q('actions').hidden = false;
    message();
    sync();
  }
  async function pick(src, input, id) {
    const ticket = ++version;
    clearImage();
    picking = true;
    sync();
    message('Đang chuẩn bị ảnh…');
    const result = await handlers.onPickVoiceShareSource(src, input, id);
    if (ticket !== version || box.hidden) return;
    picking = false;
    if (result?.ok && result.item && (!result.isSourceCurrent || result.isSourceCurrent())) {
      unsubscribe = result.watchSource?.(validateShareSource);
      preview({ ...result, baseItem: result.baseItem || result.item });
    } else {
      message(result?.message || 'Ảnh nguồn đã thay đổi. Hãy chọn lại ảnh.', true);
      sync();
    }
  }
  for (const button of sources) button.addEventListener('click', () => {
    const src = button.dataset.shareSrc;
    select.hidden = true;
    select.replaceChildren();
    select.onchange = null;
    fileTicket = null;
    if (src === 'file') {
      fileTicket = version;
      file.click();
      return;
    }
    if (src === 'viewport') return void pick(src);
    const choices = handlers.onListVoiceShareSources(src);
    if (choices.length <= 1) return void pick(src, null, choices[0]?.id);
    clearImage();
    message();
    select.add(new Option('Chọn ảnh…', ''));
    choices.forEach(({ name }, i) => select.add(new Option((i + 1) + '. ' + (name || 'Ảnh'), String(i))));
    select.hidden = false;
    select.onchange = () => {
      if (!select.value) return clearImage();
      void pick(src, null, choices[Number(select.value)].id);
    };
    select.focus();
  });
  file.addEventListener('change', () => {
    const input = file.files?.[0];
    file.value = '';
    if (input && fileTicket === version && !box.hidden) void pick('file', input);
    fileTicket = null;
  });
  q('annotate').addEventListener('click', () => {
    if (!draft) return;
    const current = draft;
    closeEditor = handlers.onAnnotateVoiceShareDraft(current, (result) => {
      if (draft !== current) return;
      closeEditor = null;
      preview({ ...current, item: result.annotatedItem, annotations: result.annotations });
    });
  });
  q('zoom').addEventListener('click', () => {
    if (!draft || zoom) return;
    const dialog = document.createElement('dialog');
    dialog.setAttribute('aria-label', 'Xem ảnh chia sẻ');
    dialog.innerHTML = '<button type="button">Đóng</button><img alt="Ảnh chia sẻ" style="display:block;max-width:85vw;max-height:75vh">';
    dialog.querySelector('img').src = draft.item.dataUrl;
    dialog.querySelector('button').onclick = () => dialog.close();
    dialog.onclose = () => { dialog.remove(); if (zoom === dialog) zoom = null; };
    zoom = dialog;
    document.body.append(dialog);
    dialog.showModal();
  });
  async function dispatch(askNow) {
    validateShareSource();
    if (!draft || sending || picking) return;
    const ticket = version;
    sending = true;
    sync();
    message('Đang gửi ảnh…');
    const { item, isSourceCurrent } = draft;
    const result = await handlers.onSendVoiceShare({ item, isSourceCurrent, note: note.value, askNow });
    if (ticket !== version) return;
    sending = false;
    if (result?.frameSent) {
      reset(false);
      const partial = result.deliveryStatus === 'client_sent_context_failed';
      message('Máy đã gửi 1 ảnh (' + result.summary + ').' + (partial ? ' Chưa gửi được lời nhắn. Không gửi lại ảnh.' : ''), partial);
      toggle.focus();
    } else {
      message(result?.message || 'Không thể chia sẻ ảnh.', true);
      sync();
    }
  }
  note.oninput = sync;
  q('send').onclick = () => void dispatch(false);
  q('ask').onclick = () => void dispatch(true);
  q('cancel').onclick = () => { closeShareComposer(); toggle.focus(); };
  toggle.onclick = () => {
    if (!box.hidden) return closeShareComposer();
    box.hidden = false;
    message();
    sync();
  };
  bar.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || box.hidden || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    q('cancel').click();
  });
  function render(next) {
    const changed = snap?.sessionId !== next.sessionId || snap?.shareGeneration !== next.shareGeneration;
    snap = next;
    if (changed || ((!snap.active || snap.plan) && !box.hidden)) reset(false);
    toggle.disabled = !snap.canShareImage;
    const count = snap.stats?.imagesShared;
    const label = (snap.lang === 'en-US' ? '📸 Share' : '📸 Ảnh') + (count ? ' (' + count + ')' : '');
    if (toggle.textContent !== label) toggle.textContent = label;
    toggle.title = snap.lastSharedImageSummary || 'Chia sẻ 1 ảnh một lần vào phiên Live Voice';
    if (!box.hidden) sync();
  }
  return { render, closeShareComposer, validateShareSource };
}

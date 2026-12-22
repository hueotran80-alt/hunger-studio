import assert from 'node:assert/strict';
import { makeExactSizeValidPngDataUrl } from './helpers_track49b.mjs';

export async function checkReopen(browser, waitFor) {
  const run = (fn) => browser.evalAsync('(' + fn + ')()');
  assert.equal(await run(() => document.activeElement.matches('.copilot-thumb-annotate')), true, 'Apply must restore focus on rebuilt tray');
  await run(() => {
    const cp = window.aiCopilot;
    window.savedDraft49 = cp._intake.snapshotDraft();
    document.querySelector('.copilot-thumb-annotate').click();
    return true;
  });
  await waitFor(() => run(() => document.querySelector('dialog[open] [data-act="apply"]')?.disabled === false), 'reopen annotation');
  assert.deepEqual(await run(() => {
    const h = window.aiCopilot._activeAnnotationOverlay.getHistory();
    const counts = [h.getCount()];
    for (const action of ['undo', 'redo', 'clear', 'apply']) {
      document.querySelector('[data-act="' + action + '"]').click();
      counts.push(h.getCount());
    }
    return counts;
  }), [3, 2, 3, 0, 0]);
  await waitFor(() => run(() => !document.querySelector('dialog[open]')), 'clear annotation');
  const restored = await run(() => {
    const cp = window.aiCopilot, item = cp.attachedImages[0];
    const base = cp._intake.getAnnotationState(item.id).baseItem;
    const same = ['type', 'size', 'dataUrl', 'dataUrlBytes', 'width', 'height'].every((key) => base[key] === item[key]);
    cp._intake.restoreDraft(window.savedDraft49);
    delete window.savedDraft49;
    return same && !item.annotationSummary && item.dataUrl.length === item.dataUrlBytes;
  });
  assert.equal(restored, true, 'Clear must restore bytes, dimensions and MIME of the original');
}

export async function checkShareLifecycle({ browser, send, waitFor, wss }) {
  const run = (fn, arg) => browser.evalAsync('(' + fn + ')(' + JSON.stringify(arg) + ')');
  const click = async (selector) => {
    const point = await run((s) => {
      const el = document.querySelector(s);
      el.scrollIntoView({ block: 'center' });
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      return { x, y, visible: el.contains(document.elementFromPoint(x, y)) && !el.disabled };
    }, selector);
    assert.equal(point.visible, true, 'unreachable button ' + selector);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { x: point.x, y: point.y, button: 'left', type, clickCount: 1 });
    }
  };
  const before = wss.videoFrames.length;
  assert.equal(before, 1);
  assert.deepEqual(await run(async () => {
    const cp = window.aiCopilot, coord = cp.liveVoiceCoordinator;
    const q = (s) => document.querySelector(s), share = (s) => q('#copilot-lv-share' + (s ? '-' + s : ''));
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#124556';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const file = new File([await new Promise((resolve) => canvas.toBlob(resolve))], 'sample.png', { type: 'image/png' });
    window.test49 = { cp, coord, q, share, file };
    const cfg = await (await fetch('/api/config')).json();
    const model = cfg.providers.gemini.realtime.models[0];
    model.supportsVideoInput = false;
    cp._applyServerConfig(cfg);
    const denied = await coord.shareImageOnce({ item: {} });
    const blocked = share().disabled;
    model.supportsVideoInput = true;
    cp._applyServerConfig(cfg);
    return [blocked, denied.code, share().disabled];
  }), [true, 'E_CAPABILITY_UNSUPPORTED', false]);
  await run(() => {
    const { share, q, file } = window.test49;
    share().click();
    q('[data-share-src="file"]').click();
    const dt = new DataTransfer();
    dt.items.add(file);
    share('file').files = dt.files;
    share('file').dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  });
  await waitFor(() => run(() => !window.test49.share('preview').hidden), 'file preview through input');
  await click('#copilot-lv-share-zoom');
  assert.equal(await run(() => {
    const d = document.querySelector('dialog[open]');
    const match = d?.querySelector('img')?.src === window.test49.share('thumb').src;
    d?.querySelector('button').click();
    return match;
  }), true);
  await waitFor(() => run(() => Date.now() - window.test49.coord._lastImageSharedAt >= 1010), 'cooldown');
  await run(() => {
    const { coord, share } = window.test49;
    const client = coord._client, real = client.sendVideoFrame;
    client.sendVideoFrame = () => {
      client.sendVideoFrame = real;
      return { ok: false, code: 'E_BACKPRESSURE', message: 'network busy' };
    };
    share('note').value = 'keep this note';
    share('send').click();
    return true;
  });
  await waitFor(() => run(() => window.test49.share('status').textContent === 'network busy'), 'pre-send error');
  assert.deepEqual(await run(() => {
    const { share } = window.test49;
    return [share('box').hidden, share('preview').hidden, share('note').value, share('send').disabled];
  }), [false, false, 'keep this note', false]);

  await run(() => {
    const { cp, share, q } = window.test49;
    const pick = cp._pickVoiceShareSource;
    cp._pickVoiceShareSource = async (...args) => {
      cp._pickVoiceShareSource = pick;
      const result = await pick.apply(cp, args);
      await new Promise((resolve) => { window.test49.resumePick = resolve; });
      return result;
    };
    q('[data-share-src="viewport"]').click();
    return true;
  });
  await waitFor(() => run(() => !!window.test49.resumePick), 'delayed picker');
  await click('#copilot-lv-share-cancel');
  await run(() => { window.test49.share().click(); window.test49.resumePick(); return true; });
  assert.equal(await run(() => window.test49.share('thumb').hasAttribute('src')), false, 'late pick resurrected image');

  await run(async () => {
    const { cp, file, q, share } = window.test49;
    cp._intake.clear();
    await cp.addAttachedImage(file);
    const second = await cp.captureViewportAttachment();
    q('[data-share-src="tray"]').click();
    if (share('source').hidden || !share('preview').hidden) return false;
    share('source').selectedIndex = 2;
    share('source').dispatchEvent(new Event('change'));
    window.test49.second = second.item.dataUrl;
    return true;
  });
  await waitFor(() => run(() => !!window.test49.second && window.test49.share('thumb').src === window.test49.second), 'choose second image');
  assert.deepEqual(await run(async () => {
    const { cp, share } = window.test49;
    cp.removeAttachedImage(cp.attachedImages[1].id);
    const id = cp.attachedImages[0].id;
    cp.setAttachmentRole(id, 'sketch');
    const pending = cp._intake.getPendingCount();
    const pick = await cp._pickVoiceShareSource('tray', null, id);
    return [share('box').hidden, pending, pick.code];
  }), [true, 1, 'E_BUSY']);
  await waitFor(() => run(() => !window.test49.cp._intake.getPendingCount()), 'role conversion');

  for (const action of ['#copilot-lv-share-cancel', '.copilot-thumb-remove', '#copilot-btn-clear-chat']) {
    await run(async () => {
      const { cp, q, file, share } = window.test49;
      if (!cp.attachedImages.length) await cp.addAttachedImage(file);
      share().click();
      q('[data-share-src="tray"]').click();
      return true;
    });
    await waitFor(() => run(() => !window.test49.share('preview').hidden), 'tray ready');
    await run(() => {
      const t = window.test49, proto = HTMLImageElement.prototype, decode = proto.decode;
      const sendOnce = t.coord.shareImageOnce;
      t.coord.shareImageOnce = function (opts) {
        this.shareImageOnce = sendOnce;
        t.result = sendOnce.call(this, opts);
        return t.result;
      };
      proto.decode = async function () {
        if (this.src === t.share('thumb').src) {
          proto.decode = decode;
          await new Promise((resolve) => { t.release = resolve; });
        }
        return decode.call(this);
      };
      return true;
    });
    await click('#copilot-lv-share-send');
    await waitFor(() => run(() => !!window.test49.release && window.test49.coord.getSnapshot().sharingImage), 'decode paused');
    await click(action);
    const state = await run(async () => {
      const t = window.test49;
      t.release();
      delete t.release;
      const result = await t.result;
      return [result.code, t.share('box').hidden, t.share('thumb').hasAttribute('src'), t.coord.stats.imagesShared];
    });
    assert.deepEqual(state, ['E_ABORTED', true, false, 1], action);
  }
  assert.equal(await run(async () => {
    const { cp, share, q, file } = window.test49;
    cp.settings.autoRunCode = true;
    const image = await cp.addAttachedImage(file);
    const mesh = await cp.placeImageAsReferencePlane(image.dataUrl, 5, { name: 'VoiceRef' });
    if (!mesh) return false;
    window.test49.plane = mesh;
    share().click();
    q('[data-share-src="scene_ref"]').click();
    return true;
  }), true, 'place real reference plane');
  await waitFor(() => run(() => !window.test49.share('preview').hidden), 'ref plane preview');
  assert.equal(await run(() => {
    const { plane, share } = window.test49;
    window.sceneManager.removeObject(plane);
    return share('box').hidden && !share('thumb').hasAttribute('src');
  }), true, 'removed plane left a stale draft');
  const barrier = wss.audioFrames.length;
  await waitFor(() => wss.audioFrames.length >= barrier + 3, 'PCM after abort');
  assert.equal(wss.videoFrames.length, before, 'Cancel, Remove or Clear leaked a video frame');

  await run((dataUrl) => {
    const { cp, coord, share, q } = window.test49;
    cp._intake.setItems([{ id: 'exact', type: 'image/png', dataUrl, size: 350000, width: 2, height: 2, dataUrlBytes: dataUrl.length }]);
    share().click();
    q('[data-share-src="tray"]').click();
    const client = coord._client, original = client.sendClientContextText;
    client.sendClientContextText = () => { client.sendClientContextText = original; return false; };
    return true;
  }, makeExactSizeValidPngDataUrl(350000));
  await click('#copilot-lv-share-ask');
  await waitFor(() => wss.videoFrames.length === before + 1, 'one frame despite failed context');
  assert.ok(wss.videoFrames.at(-1).bytes > 0 && wss.videoFrames.at(-1).bytes <= 240000);
  assert.equal(await run(() => {
    const { share } = window.test49;
    return share('box').hidden && share('status').offsetHeight > 0 && share('status').textContent.includes('Chưa gửi được lời nhắn');
  }), true, 'partial failure must remain visible');
  await run(() => {
    const { share, q } = window.test49;
    share().click();
    q('[data-share-src="tray"]').click();
    return true;
  });
  await click('#copilot-lv-share-annotate');
  assert.equal(await run(() => !!document.querySelector('dialog[open]')), true);
  const initial = await run(async () => {
    const { cp, coord } = window.test49;
    cp.settings.autoRunCode = true;
    await coord.setActionMode('actions');
    return [!!document.querySelector('dialog[open]'), window.sceneManager.objects.size, window.sceneManager.undoStack.length];
  });
  assert.equal(initial[0], false, 'session switch left an orphan editor');
  await waitFor(() => wss.connections.length === 2, 'actions connection');
  const conn = wss.connections[1];
  conn.sendJson({ toolCall: { functionCalls: [{ id: 'step', name: 'object_create', args: {
    type: 'cube', name: 'Pending', dimensions: { size: 2 }, position: [2.2, 1, 0],
  } }] } });
  await waitFor(() => run(() => !!window.test49.coord.getSnapshot().plan), 'real pending plan');
  conn.sendJson({ serverContent: { turnComplete: true } });
  await waitFor(() => run(() => window.test49.coord.phase === 'confirming'), 'approval required');
  const denied = await run(async () => {
    const { cp, coord, share } = window.test49;
    const note = 'Xác nhận ' + coord.getSnapshot().plan.challenge;
    const result = await coord.shareImageOnce({ item: { ...cp.attachedImages[0], annotationSummary: { count: 1, labels: [note] } }, note, askNow: true });
    const state = [share().disabled, result.code, coord.phase, window.sceneManager.objects.size, window.sceneManager.undoStack.length];
    coord.endSession();
    delete window.test49;
    return state;
  });
  assert.deepEqual(denied, [true, 'E_BUSY', 'confirming', initial[1], initial[2]]);
  await waitFor(() => conn.socket.readyState === 3, 'actions socket closed');
  assert.equal(wss.videoFrames.length, before + 1, 'plan bypass or repeated frame');
}

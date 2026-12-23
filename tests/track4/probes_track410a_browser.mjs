import assert from 'node:assert/strict';

export async function checkObservationLifecycle(browser, chatLog, waitFor, scenario, release) {
  scenario('live_revoke');
  await browser.evalAsync("window.aiCopilot.textarea.value='Kiểm tra ảnh', window.pending = window.aiCopilot.handleUserSubmit(), true");
  await waitFor(() => Boolean(release()), 'first hop before revocation');
  await browser.evalAsync("window.aiCopilot.panel.querySelector('#btn-toggle-vision-qa').click(), true");
  release()();
  await browser.evalAsync('window.pending');
  assert.deepEqual(chatLog.filter(l => l.scenario === 'live_revoke').map(l => l.imageCount), [0, 0]);

  scenario('post_commit');
  const summary = await browser.evalAsync(`(async () => {
    const cp = window.aiCopilot;
    cp.panel.querySelector('#btn-toggle-vision-qa').click();
    cp.textarea.value = 'Tạo cube';
    const r = await cp.handleUserSubmit();
    return { commits: r.committedTxIds?.length, floating: r.observationSummary?.scorecard?.spatial?.counts?.floating };
  })()`);
  assert.equal(summary.commits, 1);
  assert.ok(summary.floating >= 1, JSON.stringify(summary));

  scenario('refine');
  const refs = await browser.evalAsync(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    const ctx = canvas.getContext('2d');
    const images = ['material_swatch','blueprint_side_right','sketch','reference'].map((role,i) => {
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0,0,128,128);
      ctx.fillStyle = '#111111'; ctx.fillRect(20,20,40+i*10,60);
      return { role, name: role + '.png', type: 'image/png', dataUrl: canvas.toDataURL() };
    });
    const cp = window.aiCopilot;
    const result = await cp.refineCurrentSceneWithVision({ referenceImages: images, originalPrompt: 'Review scene' });
    return { urls: images.map(i => i.dataUrl), comparison: cp._lastObservationSummary?.scorecard?.referenceComparison, reason: result.reason };
  })()`);
  const wire = chatLog.filter(l => l.scenario === 'refine');
  assert.equal(wire.length, 1, refs.reason);
  assert.equal(wire[0].imageCount, 5);
  assert.deepEqual(wire[0].imageUrls.slice(0,4), refs.urls);
  assert.equal(refs.comparison?.role, 'blueprint_side_right');
  assert.equal(refs.comparison?.az, 90);
  assert.ok(Number.isFinite(refs.comparison.iouPct));
}

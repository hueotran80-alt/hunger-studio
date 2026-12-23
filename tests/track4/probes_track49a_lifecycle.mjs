import assert from 'node:assert/strict';

// Even a provider that ignores AbortSignal and resolves late must not execute its script.
export async function checkVisionClear(c, dataUrl) {
  const qa = c.settings.visualCritique;
  const snapshot = c._captureDiagnosticSnapshot;
  const request = c._callWithFailover;
  const execute = c.executeGeneratedCode;
  try {
    c.settings.visualCritique = true;
    c._captureDiagnosticSnapshot = () => ({ dataUrl, metrics: { minY: 0 } });
    for (const clear of ['clearConversationOnly', 'clearSceneAndContext']) {
      const turn = c._turnController.beginTurn();
      assert.ok(turn?.isActive());
      assert.equal(c._activeTurnHasImages, false);
      let release;
      let executed = false;
      c.executeGeneratedCode = async () => { executed = true; return true; };
      c._callWithFailover = async (_provider, _prompt, images) => {
        assert.equal(images[0].dataUrl, dataUrl);
        await new Promise((resolve) => { release = resolve; });
        return { code: 'studio.clearScene();' };
      };
      const pending = c.refineCurrentSceneWithVision({ turn });
      await Promise.resolve(); // Multi-view capture completes asynchronously.
      assert.equal(typeof release, 'function');
      c[clear]();
      release();
      const result = await pending;
      assert.equal(turn.signal.aborted, true, 'Pass 2 must abort after ' + clear);
      assert.equal(result.aborted, true);
      assert.equal(executed, false);
    }
  } finally {
    c.settings.visualCritique = qa;
    c._captureDiagnosticSnapshot = snapshot;
    c._callWithFailover = request;
    c.executeGeneratedCode = execute;
  }
}

// Chromium uses the real execution worker. Hold the second response until the UI has cleared.
export async function checkLateVision(browser, requests, waitFor, getReply) {
  for (const scene of [true, false]) {
    const start = requests.length;
    await browser.evalAsync(`(() => {
      const c = window.aiCopilot;
      c.clearSceneAndContext();
      c.settings.visualCritique = c.settings.autoRunCode = true;
      c.textarea.value = 'Build a house';
      window.pendingVision = c.handleUserSubmit();
      return true;
    })()`);
    const reply = await waitFor(getReply, 'viewport request after text-only build');
    const count = (request) => request.body.messages.flatMap(m => m.content).filter(p => p.type === 'image_url').length;
    assert.deepEqual(requests.slice(start).map(count), [0, 1]);
    const before = await browser.evalAsync(`(() => {
      const sm = window.sceneManager;
      const names = () => [...sm.objects.values()].map(o => o.name);
      const first = names();
      window.aiCopilot.panel.querySelector('${scene ? '[data-action="clear-scene"]' : '#copilot-btn-clear-chat'}').click();
      const T = window.THREE;
      const fresh = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
      fresh.name = 'AfterClear';
      sm.addObject(fresh);
      return { first, names: names(), undo: sm.undoStack.length };
    })()`);
    reply();
    const after = await browser.evalAsync(`(async () => {
      const result = await window.pendingVision;
      delete window.pendingVision;
      const sm = window.sceneManager;
      return { aborted: result.aborted, names: [...sm.objects.values()].map(o => o.name),
        undo: sm.undoStack.length, turns: window.aiCopilot.conversationContext.turns.length };
    })()`);
    assert.deepEqual(before.first, ['FirstPass']);
    assert.deepEqual(before.names, scene ? ['AfterClear'] : ['FirstPass', 'AfterClear']);
    assert.deepEqual(after.names, before.names, 'late Vision response replaced current scene');
    assert.equal(after.undo, before.undo);
    assert.equal(after.aborted, true);
    assert.equal(after.turns, 0);
    assert.equal(requests.length, start + 2);
  }
}

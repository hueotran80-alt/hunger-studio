/**
 * Track 4.7 Scene Intelligence — Real Chromium (`index.html`, --swiftshader) Verification.
 */
import assert from 'node:assert/strict';
import { launchCdpBrowser, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';

const srv = await startStaticTestServer({
  onRequest(req, res) {
    const clean = (req.url || '/').split('?')[0];
    if (clean === '/api/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, providers: {} }));
      return true;
    }
    return false;
  },
});

const browser = await launchCdpBrowser({ useSwiftShader: true });
try {
  await browser.navigate(`${srv.baseUrl}/index.html`);
  const res = await browser.evalAsync(`(async () => {
    const deadline = Date.now() + 30000;
    while (!(window.commandRegistry?.getTool?.('diag.intel') && window.aiCopilot && window.sceneManager)) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for Studio boot + diag.intel');
      await new Promise((r) => setTimeout(r, 150));
    }
    const THREE = await import('three');
    const sm = window.sceneManager;
    const reg = window.commandRegistry;
    const floor = new THREE.Mesh(new THREE.BoxGeometry(12, 0.2, 12), new THREE.MeshStandardMaterial());
    floor.name = 'SI_Floor'; floor.position.set(0, -0.1, 0);
    const floater = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    floater.name = 'SI_Floater'; floater.position.set(4.5, 2.5, 4.5);
    const raw = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.6, 0.6), new THREE.MeshStandardMaterial());
    raw.name = 'SI_RawNoId'; raw.position.set(3, 0.3, 0);
    sm.addObject(floor, null, false, false);
    sm.addObject(floater, null, false, false);
    sm.scene.add(raw);
    delete raw.userData.agentId;

    const camCreate = await reg.invokeTool('camera.create', [{ name: 'SI_Cam', position: [6, 4, 8], target: [0, 1, 0] }], { enforcePolicy: true, caller: 'copilot_agent' });
    const camId = camCreate.data?.agentId || null;
    const undoBefore = sm.undoStack.length;
    const intel = await reg.invokeTool('diag.intel', [{}], { enforcePolicy: true, caller: 'copilot_agent', readOnly: true });
    const spatial = await reg.invokeTool('diag.spatial', [{}], { enforcePolicy: true, caller: 'copilot_agent', readOnly: true });
    const framing = await reg.invokeTool('diag.framing', [camId, {}], { enforcePolicy: true, caller: 'copilot_agent', readOnly: true });
    const liveText = window.aiCopilot._describeLiveScene();
    const undoAfter = sm.undoStack.length;

    return {
      intelOk: intel.ok,
      spatialOk: spatial.ok,
      framingOk: framing.ok,
      viewportKnown: framing.data?.camera?.viewportKnown,
      camIdMatches: framing.data?.camera?.cameraAgentId === camId,
      floaterStatus: spatial.data?.objects?.find((o) => o.name === 'SI_Floater')?.supportStatus,
      rawAgentIdAfter: raw.userData?.agentId ?? null,
      undoDelta: undoAfter - undoBefore,
      liveLen: liveText.length,
      hasFloaterAlert: /floating/i.test(liveText),
    };
  })()`, 60000);

  assert.equal(res.intelOk, true);
  assert.equal(res.spatialOk, true);
  assert.equal(res.framingOk, true);
  assert.equal(res.viewportKnown, true, 'Browser framing must detect real viewport dimensions');
  assert.equal(res.camIdMatches, true, 'Explicit CameraManager agentId must resolve cleanly');
  assert.equal(res.floaterStatus, 'floating');
  assert.equal(res.rawAgentIdAfter, null, 'Browser read-only intel must NOT mutate raw mesh userData.agentId');
  assert.equal(res.undoDelta, 0, 'Browser read-only intel must NOT touch undoStack');
  assert.ok(res.liveLen <= 1650 && res.hasFloaterAlert, `Unexpected live digest: len=${res.liveLen} floater=${res.hasFloaterAlert}`);
  const pageErrors = browser.pageErrors || [];
  assert.equal(pageErrors.length, 0, `pageErrors: ${pageErrors.join('; ')}`);
  console.log('PASS Track 4.7 Chromium Scene Intelligence browser test', JSON.stringify(res));
} finally {
  await browser.close?.();
  await srv.close?.();
}

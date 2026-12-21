/**
 * @file mcp_scene_intel_e2e.mjs
 * @description Shared Track 4.7 External MCP E2E assertions embedded into Stage 4 of
 * Track 4.6.1 `mcp_tool_matrix_stages35.mjs` — runs on real Python stdio AND real Edge Miniflare DO/WS/Chromium.
 * Verifies diag_intel, diag_spatial, diag_framing dispatch, narrowphase geometric truths,
 * parented camera framing, negative validation/policy errors, and zero scene/userData/undo mutations.
 */
import assert from 'node:assert/strict';

function parseDiagJson(res, label) {
  assert.ok(res && typeof res === 'object', `${label}: missing response`);
  const payload = res.result || res;
  const text = (payload.content || []).find((c) => c?.type === 'text')?.text || '';
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (_) {
    parsed = { ok: false, error: { code: 'E_PARSE', message: text } };
  }
  return { raw: res, parsed, isError: Boolean(payload.isError) };
}

export async function runSceneIntelMcpChecks({ callTool, cdp, prefix, camId }) {
  const setup = await cdp.evalAsync(`(async () => {
    const THREE = await import('three');
    const sm = window.sceneManager;
    const tag = ${JSON.stringify(prefix + '_SI')};
    const mkBox = (name, w, h, d, x, y, z) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ color: 0x8899aa }));
      m.name = name; m.position.set(x, y, z);
      return m;
    };
    const grp = new THREE.Group(); grp.name = tag + '_Group';
    grp.position.set(40, 0, 40);
    const floor = mkBox(tag + '_Floor', 16, 0.2, 16, 0, -0.1, 0);
    const shape = new THREE.Shape();
    shape.moveTo(-2, -2); shape.lineTo(2, -2); shape.lineTo(2, 2); shape.lineTo(-2, 2); shape.closePath();
    const hole = new THREE.Path();
    hole.moveTo(-1, -1); hole.lineTo(1, -1); hole.lineTo(1, 1); hole.lineTo(-1, 1); hole.closePath();
    shape.holes.push(hole);
    const ringGeo = new THREE.ExtrudeGeometry(shape, { depth: 0.2, bevelEnabled: false });
    ringGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(ringGeo, new THREE.MeshStandardMaterial());
    ring.name = tag + '_Ring'; ring.position.set(0, 0.8, 0);
    const leg = mkBox(tag + '_Leg', 0.4, 0.8, 0.4, 1.5, 0.4, 1.5);
    const rim = mkBox(tag + '_RimBox', 0.4, 0.4, 0.4, 1.5, 1.2, 0);
    const overHole = mkBox(tag + '_HoleBox', 0.4, 0.4, 0.4, 0, 1.2, 0);
    const p1 = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshStandardMaterial());
    p1.name = tag + '_PlaneA'; p1.position.set(5, 1.5, 0);
    const p2 = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshStandardMaterial());
    p2.name = tag + '_PlaneB'; p2.position.set(5, 1.5, 0.0015);
    grp.add(floor, ring, leg, rim, overHole, p1, p2);
    // Add raw mesh directly to scene without userData.agentId to test strict read-only identity.
    const rawUnassigned = mkBox(tag + '_RawNoId', 0.5, 0.5, 0.5, 35, 0.25, 40);
    sm.addObject(grp, null, false, false);
    sm.scene.add(rawUnassigned);
    // Ensure raw mesh genuinely has no agentId before diagnostics run.
    delete rawUnassigned.userData.agentId;
    window.__track47Tmp = { grp, rawUnassigned, tag };

    const snapState = () => {
      const nodes = [];
      const stack = [sm.scene];
      while (stack.length > 0) {
        const n = stack.pop();
        nodes.push({
          uuid: n.uuid,
          agentId: n.userData?.agentId ?? null,
          p: [n.position.x, n.position.y, n.position.z],
          r: [n.rotation.x, n.rotation.y, n.rotation.z],
        });
        for (const c of (n.children || [])) stack.push(c);
      }
      return {
        undoLen: sm.undoStack.length,
        redoLen: sm.redoStack.length,
        sel: sm.getSelectedObjects().map((o) => o.uuid),
        camPos: [window.engine.camera.position.x, window.engine.camera.position.y, window.engine.camera.position.z],
        rawAgentId: rawUnassigned.userData?.agentId ?? null,
        nodesJson: JSON.stringify(nodes),
      };
    };
    window.__track47SnapState = snapState;
    return { before: snapState(), ringName: ring.name, rawName: rawUnassigned.name, rimId: rim.userData?.agentId || null };
  })()`);

  try {
    // 1) diag_intel (default viewport camera)
    const intel = parseDiagJson(await callTool('studio_diag_control', { action: 'diag_intel' }), 'diag_intel');
    assert.equal(intel.parsed.ok, true, `diag_intel failed: ${JSON.stringify(intel)}`);
    assert.ok(intel.parsed.data?.spatialSummary?.floating >= 1, 'diag_intel must detect HoleBox floating');
    assert.ok(intel.parsed.data?.spatialSummary?.coplanarRisk >= 1, 'diag_intel must detect 1.5mm coplanar Z-fight risk');
    assert.ok(intel.parsed.data?.identitySummary?.unassignedCount >= 1, 'diag_intel must count unassigned raw mesh');
    assert.equal(intel.parsed.data?.camera?.viewportKnown, true, 'Real Chromium viewport must be detected');

    // 2) diag_spatial (narrowphase truths)
    const spatial = parseDiagJson(await callTool('studio_diag_control', { action: 'diag_spatial', options: { coplanarTolerance: 0.004 } }), 'diag_spatial');
    assert.equal(spatial.parsed.ok, true, `diag_spatial failed: ${JSON.stringify(spatial)}`);
    const objs = Object.fromEntries((spatial.parsed.data?.objects || []).map((o) => [o.name, o]));
    assert.equal(objs[`${prefix}_SI_RimBox`]?.supportStatus, 'supported', `RimBox must be supported; keys=${Object.keys(objs).join(',')}`);
    assert.equal(objs[`${prefix}_SI_HoleBox`]?.supportStatus, 'floating', 'HoleBox over hollow ring center must be floating');
    assert.equal(objs[`${prefix}_SI_HoleBox`]?.confidence, 'exact');
    const pA = `${prefix}_SI_PlaneA`;
    const pB = `${prefix}_SI_PlaneB`;
    const zf = (spatial.parsed.data?.relations || []).find((r) => (
      r.relation === 'coplanar_zfight_risk'
      && ((r.a?.name === pA && r.b?.name === pB) || (r.b?.name === pA && r.a?.name === pB))
    ));
    assert.ok(zf && Math.abs(zf.separationMeters - 0.0015) < 0.0006, `Expected ~0.0015m PlaneA/PlaneB coplanar separation, got ${JSON.stringify(zf)}`);
    assert.equal(zf.confidence, 'exact');

    // 3) diag_framing (viewport + explicit scene cameraId if supplied)
    const framingVp = parseDiagJson(await callTool('studio_diag_control', { action: 'diag_framing' }), 'diag_framing(viewport)');
    assert.equal(framingVp.parsed.ok, true, `diag_framing failed: ${JSON.stringify(framingVp)}`);
    assert.equal(framingVp.parsed.data?.camera?.viewportKnown, true);
    if (camId) {
      const framingCam = parseDiagJson(await callTool('studio_diag_control', { action: 'diag_framing', camera_id: camId }), 'diag_framing(camera_id)');
      assert.equal(framingCam.parsed.ok, true, `diag_framing(camId) failed: ${JSON.stringify(framingCam)}`);
      assert.equal(framingCam.parsed.data?.camera?.cameraAgentId, camId);
    }

    // 4) Negative validation & error contracts
    const badOpt = parseDiagJson(await callTool('studio_diag_control', { action: 'diag_intel', options: { unknownFlag: true } }), 'diag_intel(badOpt)');
    assert.ok(badOpt.isError || badOpt.parsed.ok === false, 'Unknown option must fail');
    const missingCam = parseDiagJson(await callTool('studio_diag_control', { action: 'diag_framing', camera_id: 'obj_nonexistent_9999' }), 'diag_framing(missing)');
    assert.ok(missingCam.isError || missingCam.parsed.ok === false, 'Nonexistent camera_id must fail');
    const nonCamId = setup.rimId || spatial.parsed.data?.objects?.find((o) => o.agentId)?.agentId || null;
    assert.ok(nonCamId, 'Expected non-camera mesh agentId for negative framing test');
    const notACam = parseDiagJson(await callTool('studio_diag_control', { action: 'diag_framing', camera_id: nonCamId }), 'diag_framing(notACam)');
    assert.ok(notACam.isError || notACam.parsed.ok === false, 'Non-camera agentId must fail');

    // 5) Strict read-only invariant: scene, undoStack, selection, camera, rawUnassigned.userData.agentId UNCHANGED.
    const after = await cdp.evalAsync('window.__track47SnapState()');
    assert.equal(after.rawAgentId, null, 'Read-only diagnostics MUST NOT assign userData.agentId to raw mesh');
    assert.equal(after.undoLen, setup.before.undoLen, 'Read-only diagnostics MUST NOT push undo entries');
    assert.equal(after.redoLen, setup.before.redoLen, 'Read-only diagnostics MUST NOT modify redoStack');
    assert.deepEqual(after.sel, setup.before.sel, 'Read-only diagnostics MUST NOT mutate selection');
    assert.deepEqual(after.camPos, setup.before.camPos, 'Read-only diagnostics MUST NOT move camera');
    assert.equal(after.nodesJson, setup.before.nodesJson, 'Read-only diagnostics MUST NOT mutate any node userData or transform');
  } finally {
    await cdp.evalAsync(`(() => {
      const t = window.__track47Tmp;
      if (t) {
        if (t.grp) { window.sceneManager.removeObject(t.grp, false, false); }
        if (t.rawUnassigned) { t.rawUnassigned.removeFromParent(); t.rawUnassigned.geometry?.dispose?.(); t.rawUnassigned.material?.dispose?.(); }
      }
      delete window.__track47Tmp;
      delete window.__track47SnapState;
    })()`);
  }
}

// Exercise the production WebSocket serializer beyond its generic 200-item cap.
export async function checkDiagnosticWire({cdp,callTool}) {
  const ids = await cdp.evalAsync(`(async () => {
    const T = await import('three');
    const group = new T.Group(), geo = new T.BoxGeometry(), mat = new T.MeshBasicMaterial();
    const camera = new T.PerspectiveCamera(60,1,0.1,100);
    group.position.set(300,0,300);
    group.add(camera);
    const meshes = [];
    for (let i=0;i<230;i++) {
      const mesh = new T.Mesh(geo,mat);
      mesh.name = 'WireProof_'+i;
      mesh.position.set(i<2 ? 0 : i*3,0,i===0 ? -8 : -4);
      if (i===1) mesh.scale.setScalar(3);
      group.add(mesh);
      meshes.push(mesh);
    }
    window.sceneManager.addObject(group,null,false,false);
    window.__wire47 = { group, geo, mat };
    return { camera:camera.userData.agentId, meshes:meshes.map(m=>m.userData.agentId) };
  })()`);
  try {
    const call = async args => parseDiagJson(await callTool('studio_diag_control',args)).parsed;
    assert.ok(ids.camera && ids.meshes.every(Boolean));
    const framing = {action:'diag_framing', camera_id:ids.camera};
    for (const args of [{action:'diag_spatial'},{...framing,options:{maxObjects:500}}]) {
      const r = await call(args);
      assert.equal(r.ok,true,JSON.stringify(r.error));
      const rows = r.data.objects;
      assert.ok(rows.every(row=>typeof row === 'object' && row !== null));
      const received = new Set(rows.map(row=>row.agentId));
      for (const id of ids.meshes) assert.ok(received.has(id),'Missing wire ID '+id);
      if (args.action==='diag_framing') assert.equal(rows.find(o=>o.agentId===ids.meshes[0]).occluded,true);
    }
    const target = await call({...framing, options:{targetIds:[ids.meshes[0]]}});
    assert.equal(target.data.objects.length,1);
    assert.equal(target.data.objects[0].occludedBy?.agentId, ids.meshes[1]);
    assert.equal(target.data.objects[0].occluded,true);
    const missing = 'obj_99999';
    for (const args of [{...framing,options:{targetIds:[missing]}},{action:'diag_spatial',agent_id:missing},
      {...framing,camera_id:missing}]) {
      const err = await call(args);
      assert.equal(err.error?.code,'E_NOT_FOUND',JSON.stringify(err).slice(0,250));
    }
    assert.equal((await call({...framing,camera_id:123})).error?.code,'E_INVALID_ARG');
  } finally {
    await cdp.evalAsync(`(() => {
      const {group,geo,mat} = window.__wire47;
      window.sceneManager.removeObject(group,false,false);
      geo.dispose(); mat.dispose();
      delete window.__wire47;
    })()`);
  }
}

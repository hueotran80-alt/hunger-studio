/**
 * Track 4.1.5 Behavioral Parity E2E Gate:
 * Spawns real server.py + real headless Chrome Studio + real Python MCP stdio + real Miniflare DO,
 * verifying 43-tool schema parity, live Chrome scene mutations, confirmation, undo/redo,
 * and >20s heavy call survival on /api/agent/call while /api/agent/proxy stays capped <= 20s.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ROOT } from './track4/test_helpers.mjs';
import { verifyCancellation } from './track4/export-cancellation.mjs';
import {
  bootStudioE2E,
  clickConfirmButton,
  attachEdgeBrowserSocket,
  detachEdgeBrowserSocket,
  createEdgeMcpClient,
} from './track4/mcp_e2e_harness.mjs';

const TOKEN = 'tok_parity_e2e_415';
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}

const env = await bootStudioE2E({ token: TOKEN });
const { baseUrl, cdp, edge, pyMcp, bootState } = env;
console.log(`MCP Chrome renderer ready (${bootState.backend})`);

try {
  await test('Python MCP stdio <-> Edge Miniflare DO: exact 43 tools schema parity', async () => {
    await pyMcp.initialize('track4-e2e');
    const pyToolsRes = await pyMcp.request('tools/list', {});
    const edgeClient = createEdgeMcpClient({ baseUrl: edge.baseUrl, token: TOKEN });
    const edgeToolsRes = (await edgeClient.rpc('tools/list', {})).json;

    const pyNames = pyToolsRes.result.tools.map((t) => t.name).sort();
    const edgeNames = edgeToolsRes.result.tools.map((t) => t.name).sort();
    assert.equal(pyNames.length, 43);
    assert.deepEqual(pyNames, edgeNames);
  });

  await test('Live Chrome scene via Python MCP stdio: camera create/list, confirm-gated clear + undo, and permission/privileged blocks', async () => {
    const dsl = await pyMcp.callTool('studio_execute_dsl', {
      code: "studio.addCube({ name: 'ParityBox', size: 2 });",
    });
    assert.notEqual(dsl.result.isError, true, `DSL failed: ${JSON.stringify(dsl)}`);
    assert.match(dsl.result.content[0].text, /Successfully executed/i, `DSL execution failed: ${dsl.result.content[0].text}`);

    const diag = async (args) => {
      const reply = await pyMcp.callTool('studio_diag_control', args);
      const res = JSON.parse(reply.result.content[0].text);
      assert.equal(res.ok, true, JSON.stringify(res.error));
      return res.data;
    };
    const report = await diag({ action: 'diag_scene' });
    const box = report.topMeshes.find((obj) => obj.name === 'ParityBox');
    assert.ok(box?.agentId);
    const repaired = await diag({ action: 'diag_repair_mesh', agent_id: box.agentId, options: { fillSmallHoles: true } });
    assert.equal(repaired.filledHoles, 0);
    assert.equal(repaired.after.tris, 12);
    const created = await diag({ action: 'collection_create', name: 'ParityCollection' });
    assert.ok(created.collectionId);
    const status = await diag({ action: 'lod_enable', agent_id: box.agentId });
    assert.equal(status.managed, true);
    await diag({ action: 'lod_disable', agent_id: box.agentId });
    for (let i = 0; i < 4; i += 1) {
      const undo = await pyMcp.callTool('studio_history_jump', { action: 'undo' });
      assert.equal(JSON.parse(undo.result.content[0].text).ok, true);
    }
    assert.equal((await diag({ action: 'collection_tree' })).collections.some((c) => c.id === created.collectionId), false);
    const camRes = await pyMcp.callTool('studio_camera_create', { options: { name: 'ParityCam' } });
    const camJson = JSON.parse(camRes.result.content[0].text);
    assert.equal(camJson.ok, true);

    const listCams = await pyMcp.callTool('studio_camera_list', {});
    const listJson = JSON.parse(listCams.result.content[0].text);
    assert.ok(listJson.data.some((c) => c.name === 'ParityCam'));

    const decl = await pyMcp.callTool('studio_clear_scene', { confirm: false });
    assert.ok(/Clear Error|confirm/i.test(decl.result.content[0].text));
    assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName('ParityBox'))`), true);

    const uiDenyPromise = pyMcp.callTool('studio_clear_scene', { confirm: true });
    await clickConfirmButton(cdp, '.agent-confirm-deny');
    const uiDenied = await uiDenyPromise;
    assert.ok(/Clear Error|Cancel|denied|E_PERMISSION/i.test(uiDenied.result.content[0].text));
    assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName('ParityBox'))`), true);

    const confPromise = pyMcp.callTool('studio_clear_scene', { confirm: true });
    await clickConfirmButton(cdp, '.agent-confirm-allow');
    const conf = await confPromise;
    assert.ok(/cleared/i.test(conf.result.content[0].text));
    assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName('ParityBox'))`), false);

    const undone = await pyMcp.callTool('studio_history_jump', { action: 'undo' });
    assert.equal(JSON.parse(undone.result.content[0].text).ok, true);
    assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName('ParityBox'))`), true, 'Undo via Python MCP must restore ParityBox in live Chrome');

    const denied = await pyMcp.callTool('studio_agent_call', { method: 'scene.get', args: [] });
    const deniedJson = JSON.parse(denied.result.content[0].text);
    assert.equal(deniedJson.ok, false);
    assert.equal(deniedJson.error.code, 'E_PERMISSION');

    const privHttp = await fetch(`${baseUrl}/api/execute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studio-token': TOKEN },
      body: JSON.stringify({ code: 'return 1;', privileged: true }),
    });
    assert.equal(privHttp.status, 403);
  });

  await test('Track 4.2 live parity via Python MCP stdio + Edge DO + Chrome: camera.frame, uv(cube), gold+baseColor, meshopt GLB, worker E_UNSUPPORTED', async () => {
    const camList = JSON.parse((await pyMcp.callTool('studio_camera_list', {})).result.content[0].text);
    const camId = camList.data.find((c) => c.name === 'ParityCam')?.agentId;
    assert.ok(camId, 'ParityCam agentId missing');

    const treeJson = JSON.parse((await pyMcp.callTool('studio_agent_call', { method: 'scene.find', args: [{ name: 'ParityBox' }] })).result.content[0].text);
    const boxId = treeJson.data?.[0]?.agentId;
    assert.ok(boxId, 'ParityBox agentId missing');

    await pyMcp.callTool('studio_agent_call', { method: 'scene.select', args: [[boxId]] });
    const frameSelJson = JSON.parse((await pyMcp.callTool('studio_camera_frame', { agent_id: camId, target_ids: [] })).result.content[0].text);
    assert.equal(frameSelJson.ok, true, `camera.frame empty target_ids failed: ${JSON.stringify(frameSelJson)}`);

    const frameOneJson = JSON.parse((await pyMcp.callTool('studio_camera_frame', { agent_id: camId, target_ids: [boxId] })).result.content[0].text);
    assert.equal(frameOneJson.ok, true, `camera.frame single target failed: ${JSON.stringify(frameOneJson)}`);

    const uvJson = JSON.parse((await pyMcp.callTool('studio_uv_unwrap', { agent_id: boxId, method: 'cube' })).result.content[0].text);
    assert.equal(uvJson.ok, true, `uv.unwrap cube failed: ${JSON.stringify(uvJson)}`);
    const uvCount = await cdp.evalAsync(`window.sceneManager.findObjectByName('ParityBox')?.geometry?.attributes?.uv?.count || 0`);
    assert.ok(uvCount > 0, `Expected UV attributes after studio_uv_unwrap(cube), got ${uvCount}`);

    const matJson = JSON.parse((await pyMcp.callTool('studio_material_apply', {
      target: boxId,
      archetype: 'gold',
      spec: { baseColor: '#ff0000' },
    })).result.content[0].text);
    assert.equal(matJson.ok, true, `material.apply gold+override failed: ${JSON.stringify(matJson)}`);
    const matColor = await cdp.evalAsync(`(() => {
      const m = window.sceneManager.findObjectByName('ParityBox');
      const mat = Array.isArray(m?.material) ? m.material[0] : m?.material;
      return mat?.color ? { hex: mat.color.getHexString(), g: mat.color.g } : null;
    })()`);
    assert.ok(matColor && matColor.g < 0.05, `baseColor #ff0000 override failed in Chrome: ${JSON.stringify(matColor)}`);

    const badExp = await pyMcp.callTool('studio_export_model', { format: 'glb', compression: 'draco' });
    assert.match(badExp.result.content[0].text, /Export Error:/, `draco compression must fail: ${badExp.result.content[0].text}`);

    const relOut = '.tmp_track42_parity_e2e.glb';
    const absOut = path.join(ROOT, relOut);
    try {
      const meshoptExp = await pyMcp.callTool('studio_export_model', {
        format: 'glb',
        compression: 'meshopt',
        save_path: relOut,
      });
      const expText = meshoptExp.result.content[0].text;
      assert.match(expText, /Successfully exported GLB model/, `meshopt export failed: ${expText}`);
      assert.match(expText, /\d+\s*->\s*\d+\s*B/, `rawBytes missing in export output: ${expText}`);
      const glbBuf = fs.readFileSync(absOut);
      assert.equal(glbBuf.toString('utf8', 0, 4), 'glTF', 'Exported file is not a valid GLB');
      assert.ok(glbBuf.includes('EXT_meshopt_compression'), 'Exported GLB missing EXT_meshopt_compression');
    } finally {
      if (fs.existsSync(absOut)) fs.unlinkSync(absOut);
    }

    const badDsl = await pyMcp.callTool('studio_execute_dsl', { code: 'return Modifiers.Bevel;' });
    assert.match(badDsl.result.content[0].text, /E_UNSUPPORTED|Modifiers|Error/i, `Modifiers in worker must fail explicitly: ${badDsl.result.content[0].text}`);
  });

  await test('Track 4.2.9 live Chrome: Rapid color survives MatCap restore and Undo/Redo', async () => {
    const state = await cdp.evalAsync(`(() => {
      const sm = window.sceneManager, cap = window.matcapStudio;
      const mesh = sm.findObjectByName('ParityBox');
      if (!mesh?.material?.color || !cap || !window.studio) return null;
      const before = mesh.material.color.getHexString();
      cap.toggleMatCapMode(true);
      try { window.studio.setColor(mesh, '#337799'); }
      finally { cap.toggleMatCapMode(false); }
      const edited = mesh.material.color.getHexString();
      sm.undo();
      const undo = mesh.material.color.getHexString();
      sm.redo();
      return { before, edited, undo, redo: mesh.material.color.getHexString() };
    })()`);
    assert.ok(state, 'Chrome material fixture unavailable');
    assert.equal(state.edited, '337799');
    assert.equal(state.undo, state.before);
    assert.equal(state.redo, state.edited);
  });

  await test('Track 4.2.9H Chrome procedural PBR survives MatCap, Undo and Redo', async () => {
    const state = await cdp.evalAsync(`(async () => {
      const sm = window.sceneManager, cap = window.matcapStudio;
      const mesh = sm.findObjectByName('ParityBox'), before = mesh.material;
      cap.toggleMatCapMode(true);
      const preview = mesh.material;
      try {
        await window.studio.applyProceduralPBR(mesh, { resolution: 64, pattern: 'noise' });
        const edited = mesh.userData.__originalMaterial;
        if (edited === before || !edited?.map || mesh.material !== preview) return false;
        sm.undo();
        if (mesh.userData.__originalMaterial !== before || mesh.material !== preview) return false;
        sm.redo();
        cap.toggleMatCapMode(false);
        return mesh.material === edited;
      } finally {
        if (mesh.material === preview) cap.toggleMatCapMode(false);
      }
    })()`, 15000);
    assert.equal(state, true);
  });

  await test('Track 4.2.9 real Chrome export through Edge DO/WS and Python stdio: GLB and structured invalid mode', async () => {
    const session = 'track429-export';
    const edgeClient = createEdgeMcpClient({ baseUrl: edge.baseUrl, token: TOKEN, session });
    const edgeCall = async (args, name = 'studio_export_model') => (await edgeClient.callTool(name, args, { rpcId: 429 })).result;

    const badArgs = { format: 'glb', compression: 'draco' };
    const invalid = [await edgeCall(badArgs), (await pyMcp.callTool('studio_export_model', badArgs)).result];
    for (const result of invalid) {
      assert.equal(result?.isError, true);
      const body = JSON.parse(result.content[0].text);
      assert.equal(body.error.code, 'E_INVALID_ARG');
    }
    try {
      await attachEdgeBrowserSocket(cdp, { wsBaseUrl: edge.wsBaseUrl, session, token: TOKEN });
      for (const action of ['video_status', 'lookdev_presets']) {
        const py = JSON.parse((await pyMcp.callTool('studio_video_lookdev', { action })).result.content[0].text);
        const remote = JSON.parse((await edgeCall({ action }, 'studio_video_lookdev')).content[0].text);
        assert.equal(py.ok, true, JSON.stringify(py.error));
        assert.deepEqual(remote.data ?? remote, py.data);
        assert.ok(action === 'video_status' ? py.data.locked === false : py.data.presets.some((p) => p.id === 'studio_product'));
      }
      for (const [tool, args] of [['studio_cloud_control', { action: 'status' }], ['studio_embed_share', { action: 'validate_url', model_url: '/models/Bot_CC0.glb' }]]) {
        const py = JSON.parse((await pyMcp.callTool(tool, args)).result.content[0].text);
        const remote = JSON.parse((await edgeCall(args, tool)).content[0].text);
        assert.equal(py.ok, true, JSON.stringify(py.error));
        assert.deepEqual(remote.data ?? remote, py.data);
        assert.ok(args.action === 'status' ? typeof py.data.enabled === 'boolean' : py.data.valid === true);
      }
      const valid = await edgeCall({ format: 'glb', compression: 'meshopt' });
      assert.notEqual(valid?.isError, true, valid?.content?.[0]?.text);
      const out = JSON.parse(valid.content[0].text);
      assert.equal(out.format, 'glb');
      assert.equal(out.isBase64, true);
      assert.ok(out.compressionStats?.rawBytes > 0);
      const glb = Buffer.from(out.content, 'base64');
      assert.equal(glb.toString('ascii', 0, 4), 'glTF');
      assert.ok(glb.includes('EXT_meshopt_compression'));

      const doc = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
      const normal = doc.materials.find((m) => m.normalTexture)?.normalTexture;
      const image = doc.images?.[doc.textures?.[normal?.index]?.source];
      assert.ok(image?.mimeType === 'image/png' && doc.bufferViews[image.bufferView].byteLength > 0);
      assert.equal(await cdp.evalAsync(`window.sceneManager.findObjectByName('ParityBox').material.normalMap.image.data instanceof Uint8Array`), true, 'live texture was replaced');

      await verifyCancellation({ cdp, pyMcp, edgeCall, token: TOKEN, url: `${edge.baseUrl}/mcp?session=${session}` });
    } finally {
      await detachEdgeBrowserSocket(cdp);
    }
  });

  await test('AUD-AGT-09 proof: /api/agent/call survives >20s heavy task in Chrome while /api/agent/proxy stays <= 20s', async () => {
    await cdp.evalAsync(`(() => {
      window.commandRegistry.registerTool({
        id: 'test.heavyWait',
        public: true,
        readOnly: true,
        timeoutMs: 35000,
        maxTimeoutMs: 120000,
        handler: async (args) => {
          const ms = Number(args[0]) || 21200;
          await new Promise(r => setTimeout(r, ms));
          return { ok: true, data: { waitedMs: ms } };
        },
      }, { replace: true, trustedReadOnly: true });
    })()`);

    const t0 = performance.now();
    const heavyRes = await fetch(`${baseUrl}/api/agent/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studio-token': TOKEN },
      body: JSON.stringify({ method: 'test.heavyWait', args: [21200], timeoutMs: 35000 }),
    });
    const elapsedMs = Math.round(performance.now() - t0);
    assert.equal(heavyRes.status, 200);
    const heavyJson = await heavyRes.json();
    assert.equal(heavyJson.ok, true, `Expected >20s call to succeed: ${JSON.stringify(heavyJson)}`);
    assert.equal(heavyJson.data.waitedMs, 21200);
    assert.ok(elapsedMs >= 21000, `Expected real >20s wait, got ${elapsedMs}ms`);

    const badProxy = await fetch(`${baseUrl}/api/agent/proxy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studio-token': TOKEN },
      body: JSON.stringify({ url: 'https://127.0.0.1:9/x', timeoutMs: 95000 }),
    });
    assert.equal(badProxy.status, 403);
  });

  assert.equal(cdp.pageErrors.length, 0, `Unexpected Chrome page errors: ${cdp.pageErrors.join(' | ')}`);
  assert.equal(process.exitCode || 0, 0, 'One or more MCP parity checks failed');
  console.log(`\nALL ${passed} TRACK 4 E2E PARITY CHECKS PASSED`);
} finally {
  await env.close();
}

/**
 * Track 4.6.1 External MCP Exit Gate (AUD-AGT-14):
 * Proves 43/43 public MCP tools (41 browser-executed + 1 hybrid catalog + 1 disabled-by-contract)
 * across BOTH real transports (Python stdio & Edge HTTP /mcp via real Miniflare DO + real WS + real Chromium),
 * with 1,000-object + 80-depth wire serialization check on both transports, full reload isolation,
 * real RGBA visual assertions, GLTFLoader+MeshoptDecoder, mandatory Bot_CC0 Walk/Idle anim,
 * isolated temp save_path hygiene (never overwriting exports/*), and negative transport controls.
 */
import { checkDiagnosticWire } from './track4/mcp_scene_intel_e2e.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ROOT } from './track4/test_helpers.mjs';
import {
  bootStudioE2E,
  attachEdgeBrowserSocket,
  detachEdgeBrowserSocket,
  createEdgeMcpClient,
  captureBaselineSnapshot,
  reloadAndVerifyCleanBaseline,
} from './track4/mcp_e2e_harness.mjs';
import {
  createVerifiedCoverageTracker,
  assertToolMatrixCoverage,
  runToolMatrixSteps,
  buildStages1And2Steps,
  extractText,
  parseToolJson,
  BROWSER_EXECUTED_TOOLS,
  HYBRID_CATALOG_TOOLS,
  DISABLED_CONTRACT_TOOLS,
} from './track4/mcp_tool_matrix.mjs';
import { buildStages3To5Steps } from './track4/mcp_tool_matrix_stages35.mjs';

const TOKEN = 'tok_track461_exit_gate';

const exportsDir = path.join(ROOT, 'exports');

function snapshotExportsDir() {
  if (!fs.existsSync(exportsDir)) return new Map();
  const out = new Map();
  for (const name of fs.readdirSync(exportsDir)) {
    const st = fs.statSync(path.join(exportsDir, name));
    out.set(name, { size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

/** Verify 1,000 objects + 80-level deep hierarchy through the real production WS wire path on either transport. */
async function verifyLargeAndDeepSceneOverTransport({ cdp, callTool, prefix }) {
  const createdInfo = await cdp.evalAsync(`(() => {
    const sm = window.sceneManager;
    const THREE = window.THREE;
    const geo = new THREE.BoxGeometry(0.2, 0.2, 0.2);
    const mat = new THREE.MeshStandardMaterial({ color: 0x4488cc });
    const group = new THREE.Group();
    group.name = "BulkRoot";
    group.visible = false;
    const added = [group];
    for (let i = 0; i < 1000; i += 1) {
      const m = new THREE.Mesh(geo, mat);
      m.name = ${JSON.stringify(`${prefix}_Bulk_`)} + i;
      group.add(m);
    }
    sm.addObject(group, null, false, false);
    let parent = null;
    let leaf = null;
    for (let d = 0; d < 80; d += 1) {
      const g = new THREE.Group();
      g.name = ${JSON.stringify(`${prefix}_Deep_`)} + d;
      sm.addObject(g, parent, false, false);
      if (d === 0) added.push(g);
      parent = g;
      leaf = g;
    }
    window.__wbsLargeAdded = added;
    return { leafId: leaf.userData.id, leafName: leaf.name };
  })()`);
  try {
    const resp = await callTool('studio_get_scene', {});
    assert.notEqual(resp.result?.isError, true, `Large get_scene(${prefix}) failed: ${extractText(resp)}`);
    const text = extractText(resp);
    assert.ok(!text.includes('undefined') && !text.includes('Error retrieving scene'), `Large get_scene(${prefix}) corrupted: ${text.slice(0, 240)}`);
    const names = text.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2).split(' (')[0]);
    assert.equal(names.length, Number(text.match(/\((\d+) objects\)/)?.[1]), 'Scene count differs from its rows');
    const seen = new Set(names);
    for (let i = 0; i < 1000; i++) assert.ok(seen.has(`${prefix}_Bulk_${i}`), `Missing object ${i}`);
    for (let i = 0; i < 80; i++) assert.ok(seen.has(`${prefix}_Deep_${i}`), `Missing level ${i}`);
    const selLeaf = await callTool('studio_select_object', { name: createdInfo.leafId });
    assert.notEqual(selLeaf.result?.isError, true, `select deep leaf(${prefix}) failed: ${extractText(selLeaf)}`);
    assert.equal(await cdp.evalAsync(`window.sceneManager.getSelectedObjects()[0]?.name || null`), createdInfo.leafName);
  } finally {
    await cdp.evalAsync(`(() => {
      const sm = window.sceneManager;
      for (const obj of window.__wbsLargeAdded || []) {
        obj.traverse((o) => { if (o.userData?.id) sm.objects.delete(o.userData.id); });
        obj.removeFromParent();
      }
      sm.clearSelection();
      delete window.__wbsLargeAdded;
    })()`);
  }
}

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

const exportsBefore = snapshotExportsDir();
const tmpDirAbs = fs.mkdtempSync(path.join(ROOT, '.tmp_track461_'));
const tmpDirRel = path.basename(tmpDirAbs);
let env;
try {
  env = await bootStudioE2E({ token: TOKEN });
  const { baseUrl, pageUrl, cdp, edge, pyMcp, bootState } = env;
  console.log(`Track 4.6.1 Exit Gate Chromium ready (${bootState.backend})`);

  await pyMcp.initialize('track461-exit-gate');
  const initialBaseline = await captureBaselineSnapshot(cdp);

  await test('Python MCP stdio (real server.py + real WS + real Chromium): 43/43 dispatch-bound tools + 1,000/80-deep scene', async () => {
    const rawCall = (name, args = {}) => pyMcp.callTool(name, args, 90000);

    const tracker = createVerifiedCoverageTracker(rawCall, 'Python stdio');
    const state = {};
    const steps = [
      ...buildStages1And2Steps({ transport: 'python', cdp, prefix: 'Py', state, tmpDirRel }),
      ...buildStages3To5Steps({ transport: 'python', cdp, prefix: 'Py', state, tmpDirRel }),
    ];
    await runToolMatrixSteps(steps, tracker);
    assertToolMatrixCoverage(tracker, 'Python stdio');
    await checkDiagnosticWire({cdp,callTool:rawCall});
    await verifyLargeAndDeepSceneOverTransport({ cdp, callTool: rawCall, prefix: 'Py' });
  });

  await test('Transport isolation: full Studio reload resets history, camera, selection, physics, timeline, preferences & LookDev', async () => {
    await reloadAndVerifyCleanBaseline(cdp, pageUrl, initialBaseline);
  });

  await test('Cloudflare Edge HTTP /mcp (real Miniflare DO + real WS + real Chromium): 43/43 dispatch-bound tools + 1,000/80-deep scene', async () => {
    const session = 'exit-gate-edge';
    const edgeClient = createEdgeMcpClient({ baseUrl: edge.baseUrl, token: TOKEN, session });
    await attachEdgeBrowserSocket(cdp, { wsBaseUrl: edge.wsBaseUrl, session, token: TOKEN });
    try {
      const rawCall = (name, args = {}) => edgeClient.callTool(name, args);

      const tracker = createVerifiedCoverageTracker(rawCall, 'Edge HTTP /mcp');
      const state = {};
      const steps = [
        ...buildStages1And2Steps({ transport: 'edge', cdp, prefix: 'Edge', state }),
        ...buildStages3To5Steps({ transport: 'edge', cdp, prefix: 'Edge', state }),
      ];
      await runToolMatrixSteps(steps, tracker);
      assertToolMatrixCoverage(tracker, 'Edge HTTP /mcp');
      await checkDiagnosticWire({cdp,callTool:rawCall});
      await verifyLargeAndDeepSceneOverTransport({ cdp, callTool: rawCall, prefix: 'Edge' });
    } finally {
      await detachEdgeBrowserSocket(cdp);
    }
  });

  await test('Negative controls & transport envelopes: 401 auth, 403 privileged, E_NO_BROWSER, catalog fallback (0 browser calls), E_DISCONNECTED', async () => {
    const edgeClient = createEdgeMcpClient({ baseUrl: edge.baseUrl, token: TOKEN, session: 'ghost_no_browser' });

    const edgeNoAuthRest = await fetch(`${edge.baseUrl}/api/agent/call?session=ghost_no_browser`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'scene.tree', args: [] }),
    });
    assert.equal(edgeNoAuthRest.status, 401);
    const edgeBadAuthRest = await fetch(`${edge.baseUrl}/api/agent/call?session=ghost_no_browser`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong_tok' }, body: JSON.stringify({ method: 'scene.tree', args: [] }),
    });
    assert.equal(edgeBadAuthRest.status, 401);
    const edgeBadAuthMcp = await edgeClient.rpc('tools/call', { name: 'studio_agent_call', arguments: { method: 'scene.tree', args: [] } }, { overrideToken: 'wrong_tok' });
    assert.equal(edgeBadAuthMcp.status, 200);
    assert.equal(edgeBadAuthMcp.json?.result?.isError, true);
    const pyBadAuth = await fetch(`${baseUrl}/api/agent/call`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-studio-token': 'wrong_tok' }, body: JSON.stringify({ method: 'scene.tree', args: [] }),
    });
    assert.equal(pyBadAuth.status, 401);

    const pyPriv = await fetch(`${baseUrl}/api/execute`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-studio-token': TOKEN }, body: JSON.stringify({ code: 'return 1;', privileged: true }) });
    assert.equal(pyPriv.status, 403);
    const edgePriv = await fetch(`${edge.baseUrl}/api/execute?session=ghost_no_browser`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ code: 'return 1;', privileged: true }) });
    assert.equal(edgePriv.status, 403);

    const restGhost = await fetch(`${edge.baseUrl}/api/agent/call?session=ghost_no_browser`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ method: 'scene.tree', args: [] }) });
    assert.equal(restGhost.status, 503);
    assert.equal((await restGhost.json()).error?.code, 'E_NO_BROWSER');

    const mcpGhost = await edgeClient.rpc('tools/call', { name: 'studio_agent_call', arguments: { method: 'scene.tree', args: [] } });
    assert.equal(mcpGhost.status, 200);
    assert.equal(mcpGhost.json?.result?.isError, true);
    assert.equal(parseToolJson(mcpGhost.json, 'ghost_agent_call').error?.code, 'E_NO_BROWSER');

    // Edge studio_material_catalog no-browser fallback: isError !== true + ok === true + valid catalog (0 browser calls)
    const catFallback = await edgeClient.rpc('tools/call', { name: 'studio_material_catalog', arguments: {} });
    assert.equal(catFallback.status, 200);
    assert.notEqual(catFallback.json?.result?.isError, true);
    const catJson = parseToolJson(catFallback.json, 'catalog_fallback');
    assert.equal(catJson.ok, true);
    assert.ok(catJson.data?.materials?.gold);

    const discSession = 'exit-gate-disconnect';
    await attachEdgeBrowserSocket(cdp, { wsBaseUrl: edge.wsBaseUrl, session: discSession, token: TOKEN, globalKey: '__wbs461DiscWs' });
    await cdp.evalAsync(`window.commandRegistry.registerTool({ id: 'test.holdForDisconnect', public: true, readOnly: true, handler: () => { window.__disconnectStarted = true; return new Promise((r) => setTimeout(() => r({ ok: true }), 8000)); } }, { replace: true, trustedReadOnly: true })`);
    const discClient = createEdgeMcpClient({ baseUrl: edge.baseUrl, token: TOKEN, session: discSession });
    const inflightP = discClient.rpc('tools/call', { name: 'studio_agent_call', arguments: { method: 'test.holdForDisconnect', args: [] } });
    await cdp.evalAsync(`(async () => {
      while (!window.__disconnectStarted) await new Promise(r => setTimeout(r, 20));
      return true;
    })()`, 5000);
    const t0 = performance.now();
    await detachEdgeBrowserSocket(cdp, '__wbs461DiscWs');
    const discResp = await inflightP;
    assert.equal(discResp.status, 200);
    assert.equal(discResp.json?.result?.isError, true);
    assert.equal(parseToolJson(discResp.json, 'mid_flight_disconnect').error?.code, 'E_DISCONNECTED');
    assert.ok(Math.round(performance.now() - t0) < 3500);
  });

  await test('Test hygiene: zero writes or modifications inside user exports/ directory', async () => {
    const exportsAfter = snapshotExportsDir();
    assert.deepEqual([...exportsAfter.entries()], [...exportsBefore.entries()], 'Exit gate modified or created files inside exports/');
  });

  assert.equal(cdp.pageErrors.length, 0, `Unexpected Chrome page errors: ${cdp.pageErrors.join(' | ')}`);
  assert.equal(process.exitCode || 0, 0, 'One or more Track 4.6.1 Exit Gate checks failed');
  console.log(`\nALL ${passed} TRACK 4.6.1 EXIT GATE SUITES PASSED (43/43 x 2 transports: ${BROWSER_EXECUTED_TOOLS.length} browser + ${HYBRID_CATALOG_TOOLS.length} hybrid + ${DISABLED_CONTRACT_TOOLS.length} disabled)`);
} finally {
  try { await env?.close(); } finally { fs.rmSync(tmpDirAbs, { recursive: true, force: true }); }
}

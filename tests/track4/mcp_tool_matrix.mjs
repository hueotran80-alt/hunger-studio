/**
 * Track 4.6.1 Shared Public MCP Tool Matrix (43/43 honest taxonomy + strict dispatch-bound coverage + Stages 1 & 2).
 * Coverage requires ALL THREE: real callTool dispatch inside the step, valid MCP response, and passing assertions.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { MCP_CATALOG } from '../../js/agent/mcp-catalog.js';
import { encodeRgbaPng } from './bridge_contracts_probes.mjs';
import { decodePngStatsInChrome, assertViewportImageValid } from './visual_assertions.mjs';
import { clickConfirmButton } from './mcp_e2e_harness.mjs';

export const HYBRID_CATALOG_TOOLS = Object.freeze(['studio_material_catalog']);
export const DISABLED_CONTRACT_TOOLS = Object.freeze(['studio_generate_3d']);
export const BROWSER_EXECUTED_TOOLS = Object.freeze(
  MCP_CATALOG.map((t) => t.name).filter(
    (name) => !HYBRID_CATALOG_TOOLS.includes(name) && !DISABLED_CONTRACT_TOOLS.includes(name),
  ),
);
export const ALL_PUBLIC_MCP_TOOLS = Object.freeze(MCP_CATALOG.map((t) => t.name));

export function createVerifiedCoverageTracker(rawCallTool, transportLabel) {
  let seq = 0;
  const receipts = new Map();
  const verified = new Set();

  return {
    transportLabel,
    verified,
    getSeq: () => seq,
    getReceipts: (toolName) => receipts.get(toolName) || [],
    async callTool(name, args = {}) {
      const resp = await rawCallTool(name, args);
      assert.ok(resp && resp.result && Array.isArray(resp.result.content),
        `Invalid MCP response envelope for ${name} on ${transportLabel}: ${JSON.stringify(resp)}`);
      seq += 1;
      if (!receipts.has(name)) receipts.set(name, []);
      receipts.get(name).push({ seq, isError: Boolean(resp.result.isError) });
      return resp;
    },
    markVerifiedForStep(stepTools, afterSeq) {
      for (const toolName of stepTools) {
        const list = receipts.get(toolName) || [];
        const matched = list.some((r) => r.seq > afterSeq && r.isError === DISABLED_CONTRACT_TOOLS.includes(toolName));
        assert.equal(
          matched,
          true,
          `Tool "${toolName}" declared in step.tools was NEVER actually dispatched with a valid response on ${transportLabel}`,
        );
        verified.add(toolName);
      }
    },
  };
}

export function assertToolMatrixCoverage(tracker, transportLabel) {
  assert.equal(BROWSER_EXECUTED_TOOLS.length, 41, 'Expected 41 browser-executed public MCP tools');
  assert.equal(HYBRID_CATALOG_TOOLS.length, 1, 'Expected 1 hybrid catalog tool');
  assert.equal(DISABLED_CONTRACT_TOOLS.length, 1, 'Expected 1 disabled-by-contract tool');
  assert.equal(ALL_PUBLIC_MCP_TOOLS.length, 43, 'Expected 43 total public MCP tools');

  const verifiedSet = tracker.verified;
  const expected = new Set(ALL_PUBLIC_MCP_TOOLS);
  const missing = [...expected].filter((name) => !verifiedSet.has(name)).sort();
  const extra = [...verifiedSet].filter((name) => !expected.has(name)).sort();
  assert.deepEqual(missing, [], `Missing verified MCP tools on ${transportLabel}: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `Unexpected MCP tools on ${transportLabel}: ${extra.join(', ')}`);
  assert.equal(verifiedSet.size, 43, `Expected 43/43 verified MCP tools on ${transportLabel}, got ${verifiedSet.size}`);
  for (const name of ALL_PUBLIC_MCP_TOOLS) {
    assert.ok(tracker.getReceipts(name).length >= 1, `No real dispatch receipt for ${name} on ${transportLabel}`);
  }
}

export async function runToolMatrixSteps(steps, tracker) {
  for (const step of steps) {
    const beforeSeq = tracker.getSeq();
    await step.run(tracker.callTool);
    tracker.markVerifiedForStep(step.tools, beforeSeq);
  }
  return tracker.verified;
}

export function extractText(mcpResp) {
  const content = mcpResp?.result?.content || [];
  const txt = content.find((c) => c.type === 'text');
  return txt ? String(txt.text || '') : '';
}

export function extractImage(mcpResp) {
  const content = mcpResp?.result?.content || [];
  const img = content.find((c) => c.type === 'image');
  return img ? { data: String(img.data || ''), mimeType: String(img.mimeType || '') } : null;
}

export function parseToolJson(mcpResp, toolName) {
  const text = extractText(mcpResp);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${toolName} returned non-JSON text: ${text.slice(0, 240)} (${err.message})`);
  }
}

export function makeTinyPngDataUrl(r = 220, g = 40, b = 30) {
  const rgba = Buffer.alloc(4 * 4 * 4);
  for (let i = 0; i < 16; i += 1) {
    rgba[i * 4] = i % 2 === 0 ? r : 30;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = i % 2 === 0 ? b : 220;
    rgba[i * 4 + 3] = 255;
  }
  return `data:image/png;base64,${encodeRgbaPng(4, 4, rgba).toString('base64')}`;
}

export function buildStages1And2Steps({ transport, cdp, prefix, state, tmpDirRel = '' }) {
  const boxName = `${prefix}_Box`;
  const lockedName = `${prefix}_Locked`;
  const aoFloorName = `${prefix}_AoFloor`;
  const aoBlockName = `${prefix}_AoBlock`;

  return [
    {
      tools: ['studio_list_agent_tools'],
      async run(callTool) {
        const allResp = await callTool('studio_list_agent_tools', {});
        assert.notEqual(allResp.result?.isError, true, extractText(allResp));
        const allBody = parseToolJson(allResp, 'studio_list_agent_tools(all)');
        assert.equal(allBody.ok, true);
        const tools = allBody.data?.tools || [];
        const expected = await cdp.evalAsync('(async () => (await window.agent.caps()).data.tools.map(t => t.id))()');
        assert.ok(expected.length > 200 && expected.includes('scene.tree'));
        assert.equal(allBody.data.toolCount, expected.length, 'Truncated capability inventory');
        assert.deepEqual(tools.map(t => t.id).sort(), expected.sort(), 'Capability IDs differ from Studio');

        const searchResp = await callTool('studio_list_agent_tools', { query: 'scene hierarchy' });
        assert.notEqual(searchResp.result?.isError, true, extractText(searchResp));
        const searchBody = parseToolJson(searchResp, 'studio_list_agent_tools(query)');
        assert.equal(searchBody.ok, true);
        assert.ok(Array.isArray(searchBody.data) && searchBody.data.some((t) => (t.toolId || t.id) === 'scene.tree'), 'docs.search missing scene.tree');
      },
    },
    {
      tools: ['studio_generate_3d'],
      async run(callTool) {
        // Prove studio_generate_3d NEVER dispatches to the browser bridge (0 handleRequest calls)
        await cdp.evalAsync(`(() => {
          const orig = window.studioBridge.handleRequest.bind(window.studioBridge);
          window.__wbsGenSpy = { calls: 0, orig };
          window.studioBridge.handleRequest = async (...a) => { window.__wbsGenSpy.calls += 1; return orig(...a); };
        })()`);
        try {
          const resp = await callTool('studio_generate_3d', { prompt: 'make a chair' });
          assert.equal(resp.result?.isError, true, 'studio_generate_3d must return isError=true');
          const body = parseToolJson(resp, 'studio_generate_3d');
          assert.equal(body.ok, false);
          assert.equal(body.error?.code, 'E_DISABLED');
          const browserCalls = await cdp.evalAsync(`window.__wbsGenSpy.calls`);
          assert.equal(browserCalls, 0, `studio_generate_3d must not dispatch to browser (got ${browserCalls})`);
        } finally {
          await cdp.evalAsync(`if (window.__wbsGenSpy) { window.studioBridge.handleRequest = window.__wbsGenSpy.orig; delete window.__wbsGenSpy; }`);
        }
      },
    },
    {
      tools: ['studio_execute_dsl'],
      async run(callTool) {
        const resp = await callTool('studio_execute_dsl', {
          code: `studio.addCube({ name: '${boxName}', size: 2, position: [0, 1, 0] }); studio.addCube({ name: '${lockedName}', size: 1, position: [4, 0.5, 0] });`,
        });
        assert.notEqual(resp.result?.isError, true, extractText(resp));
        assert.match(extractText(resp), /Successfully executed|executed/i);
        const found = await cdp.evalAsync(`(() => {
          const b = window.sceneManager.findObjectByName(${JSON.stringify(boxName)});
          const l = window.sceneManager.findObjectByName(${JSON.stringify(lockedName)});
          if (l) l.userData.locked = true;
          return { hasBox: Boolean(b), hasLocked: Boolean(l), boxLegacyId: b?.userData?.id || null, lockedLegacyId: l?.userData?.id || null };
        })()`);
        assert.equal(found.hasBox, true, `${boxName} not created in real Chrome SceneManager`);
        assert.equal(found.hasLocked, true, `${lockedName} not created`);
        assert.ok(found.boxLegacyId, 'Real SceneManager legacy userData.id missing');
        state.boxName = boxName;
        state.boxLegacyId = found.boxLegacyId;
        state.lockedLegacyId = found.lockedLegacyId;
      },
    },
    {
      tools: ['studio_agent_call'],
      async run(callTool) {
        const okResp = await callTool('studio_agent_call', { method: 'scene.find', args: [{ name: boxName }] });
        assert.notEqual(okResp.result?.isError, true, extractText(okResp));
        const body = parseToolJson(okResp, 'studio_agent_call');
        assert.equal(body.ok, true);
        const match = body.data?.find((n) => n.name === boxName);
        assert.ok(match?.agentId, `scene.find did not return ${boxName}`);
        state.boxId = match.agentId;

        const denied = await callTool('studio_agent_call', { method: 'scene.get', args: [] });
        if (transport === 'edge') {
          assert.equal(denied.result?.isError, true, 'Edge non-public scene.get must fail with isError=true');
        }
        const deniedBody = parseToolJson(denied, 'studio_agent_call(scene.get)');
        assert.equal(deniedBody.ok, false);
        assert.equal(deniedBody.error?.code, 'E_PERMISSION');
      },
    },
    {
      tools: ['studio_get_scene', 'studio_select_object'],
      async run(callTool) {
        await cdp.evalAsync(`(() => {
          const reg = window.commandRegistry;
          window.__wbs461Spy = { invoked: [], directSelect: 0, origInvoke: reg.invokeTool.bind(reg), origSelect: window.sceneManager.select.bind(window.sceneManager) };
          reg.invokeTool = async (id, args, ctx) => { window.__wbs461Spy.invoked.push(id); return window.__wbs461Spy.origInvoke(id, args, ctx); };
          window.sceneManager.select = (...a) => { window.__wbs461Spy.directSelect += 1; return window.__wbs461Spy.origSelect(...a); };
        })()`);
        try {
          const sceneResp = await callTool('studio_get_scene', {});
          assert.notEqual(sceneResp.result?.isError, true, extractText(sceneResp));
          const txt = extractText(sceneResp);
          assert.ok(txt.includes(boxName), `studio_get_scene text missing ${boxName}: ${txt.slice(0, 200)}`);

          const selResp = await callTool('studio_select_object', { name: state.boxLegacyId });
          assert.notEqual(selResp.result?.isError, true, extractText(selResp));
          assert.equal(await cdp.evalAsync(`window.sceneManager.getSelectedObjects()[0]?.name || null`), boxName);

          const lockResp = await callTool('studio_select_object', { name: state.lockedLegacyId });
          assert.ok(lockResp.result?.isError === true || /Select Error|locked/i.test(extractText(lockResp)));
          assert.equal(await cdp.evalAsync(`window.sceneManager.getSelectedObjects()[0]?.name || null`), boxName, 'Locked select wiped selection');

          const spy = await cdp.evalAsync(`({ invoked: [...window.__wbs461Spy.invoked], directSelect: window.__wbs461Spy.directSelect })`);
          assert.ok(spy.invoked.includes('scene.tree') && spy.invoked.includes('scene.select'));
          assert.equal(spy.directSelect, 0, 'StudioBridge bypassed CommandRegistry into sceneManager.select');
        } finally {
          await cdp.evalAsync(`if (window.__wbs461Spy) { window.commandRegistry.invokeTool = window.__wbs461Spy.origInvoke; window.sceneManager.select = window.__wbs461Spy.origSelect; delete window.__wbs461Spy; }`);
        }
      },
    },
    {
      tools: ['studio_capture_viewport'],
      async run(callTool) {
        await cdp.evalAsync(`(() => {
          window.__wbs461ShotSpy = { calls: 0, origCap: window.exporter.captureViewport.bind(window.exporter), origPng: window.exporter.captureRenderPNG.bind(window.exporter) };
          window.exporter.captureViewport = async (...a) => { window.__wbs461ShotSpy.calls += 1; return window.__wbs461ShotSpy.origCap(...a); };
          window.exporter.captureRenderPNG = async (...a) => { window.__wbs461ShotSpy.calls += 1; return window.__wbs461ShotSpy.origPng(...a); };
        })()`);
        try {
          for (const dpr of [1, 2]) {
            await cdp.call('Emulation.setDeviceMetricsOverride', { width: 800, height: 500, deviceScaleFactor: dpr, mobile: false });
            await new Promise((r) => setTimeout(r, 150));
            const expSz = await cdp.evalAsync(`(() => { const c = window.app.engine.renderer.domElement; return { cw: c.clientWidth, ch: c.clientHeight }; })()`);
            const shotArgs = transport === 'python' && tmpDirRel
              ? { save_path: path.join(tmpDirRel, `viewport_${prefix}_dpr${dpr}.png`) }
              : {};
            const shotResp = await callTool('studio_capture_viewport', shotArgs);
            assert.notEqual(shotResp.result?.isError, true, extractText(shotResp));
            const img = extractImage(shotResp);
            assert.ok(img && img.data.length > 100, `studio_capture_viewport(${transport}, dpr=${dpr}) missing PNG`);
            const { stats } = await decodePngStatsInChrome(cdp, img.data);
            assert.equal(stats.width, expSz.cw, `DPR=${dpr} width must match clientWidth (${expSz.cw}), got ${stats.width}`);
            assert.equal(stats.height, expSz.ch, `DPR=${dpr} height must match clientHeight (${expSz.ch}), got ${stats.height}`);
            assertViewportImageValid(stats, `viewport(${transport}, dpr=${dpr})`);
          }
          assert.equal(await cdp.evalAsync(`window.__wbs461ShotSpy.calls`), 0, 'studio_capture_viewport bypassed into window.exporter');
        } finally {
          await cdp.call('Emulation.clearDeviceMetricsOverride').catch(() => {});
          await cdp.evalAsync(`if (window.__wbs461ShotSpy) { window.exporter.captureViewport = window.__wbs461ShotSpy.origCap; window.exporter.captureRenderPNG = window.__wbs461ShotSpy.origPng; delete window.__wbs461ShotSpy; }`);
        }
      },
    },
    {
      tools: ['studio_preferences'],
      async run(callTool) {
        const get1 = parseToolJson(await callTool('studio_preferences', { action: 'get' }), 'studio_preferences.get');
        assert.equal(get1.ok, true);
        const origMode = get1.data?.inspectorMode || 'pro';
        const nextMode = origMode === 'pro' ? 'simple' : 'pro';
        assert.equal(parseToolJson(await callTool('studio_preferences', { action: 'update', patch: { inspectorMode: nextMode } }), 'studio_preferences.update').ok, true);
        assert.equal(parseToolJson(await callTool('studio_preferences', { action: 'get' }), 'studio_preferences.get2').data?.inspectorMode, nextMode);
        await callTool('studio_preferences', { action: 'update', patch: { inspectorMode: origMode } });
      },
    },
    {
      tools: ['studio_community_list'],
      async run(callTool) {
        const resp = await callTool('studio_community_list', { category: 'all', query: '' });
        assert.notEqual(resp.result?.isError, true, extractText(resp));
        const body = parseToolJson(resp, 'studio_community_list');
        assert.equal(body.ok, true);
        assert.ok(Array.isArray(body.data?.items), 'community_list must return data.items array');
      },
    },
    {
      tools: ['studio_clear_scene', 'studio_history_inspect', 'studio_history_jump'],
      async run(callTool) {
        const blocked = await callTool('studio_clear_scene', { confirm: false });
        assert.ok(blocked.result?.isError === true || /Clear Error|confirm/i.test(extractText(blocked)));
        assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName(${JSON.stringify(boxName)}))`), true);

        const denyP = callTool('studio_clear_scene', { confirm: true });
        await clickConfirmButton(cdp, '.agent-confirm-deny');
        const denied = await denyP;
        assert.ok(denied.result?.isError === true || /Clear Error|denied|E_PERMISSION/i.test(extractText(denied)));
        assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName(${JSON.stringify(boxName)}))`), true);
        const clearP = callTool('studio_clear_scene', { confirm: true });
        await clickConfirmButton(cdp, '.agent-confirm-allow');
        const cleared = await clearP;
        assert.notEqual(cleared.result?.isError, true, extractText(cleared));
        assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName(${JSON.stringify(boxName)}))`), false);

        const hist = parseToolJson(await callTool('studio_history_inspect', {}), 'studio_history_inspect');
        assert.equal(hist.ok, true);
        assert.ok((hist.data?.undoCount ?? 0) >= 1 && Array.isArray(hist.data?.items));

        assert.equal(parseToolJson(await callTool('studio_history_jump', { action: 'undo' }), 'studio_history_jump').ok, true);
        assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName(${JSON.stringify(boxName)}))`), true);
      },
    },
    {
      tools: ['studio_material_catalog'],
      async run(callTool) {
        // Distinguish browser-connected Edge (calls material.catalog via browser) vs local Python JSON
        await cdp.evalAsync(`(() => {
          const reg = window.commandRegistry;
          window.__wbsCatSpy = { calls: 0, orig: reg.invokeTool.bind(reg) };
          reg.invokeTool = async (id, args, ctx) => { if (id === 'material.catalog') window.__wbsCatSpy.calls += 1; return window.__wbsCatSpy.orig(id, args, ctx); };
        })()`);
        try {
          const resp = await callTool('studio_material_catalog', {});
          assert.notEqual(resp.result?.isError, true, extractText(resp));
          const body = parseToolJson(resp, 'studio_material_catalog');
          assert.equal(body.ok, true);
          assert.ok(body.data?.materials?.gold, 'material catalog missing gold archetype');
          const calls = await cdp.evalAsync(`window.__wbsCatSpy.calls`);
          if (transport === 'edge') {
            assert.ok(calls >= 1, `Connected Edge studio_material_catalog must query browser material.catalog (calls=${calls})`);
          } else {
            assert.equal(calls, 0, `Python studio_material_catalog must read local catalog directly (calls=${calls})`);
          }
        } finally {
          await cdp.evalAsync(`if (window.__wbsCatSpy) { window.commandRegistry.invokeTool = window.__wbsCatSpy.orig; delete window.__wbsCatSpy; }`);
        }
      },
    },
    {
      tools: ['studio_material_calibrate'],
      async run(callTool) {
        const body = parseToolJson(await callTool('studio_material_calibrate', { spec: { baseColor: '#f7cfbf', metalness: 0.9, roughness: 0.25 } }), 'studio_material_calibrate');
        assert.equal(body.ok, true);
        assert.equal(body.data?.spec?.metalness, 1, 'Pure metal calibration must normalize metalness to 1');
      },
    },
    {
      tools: ['studio_material_apply', 'studio_material_set', 'studio_material_validate'],
      async run(callTool) {
        assert.equal(parseToolJson(await callTool('studio_material_apply', { target: state.boxId, archetype: 'gold', spec: { baseColor: '#cc2211' } }), 'studio_material_apply').ok, true);
        assert.equal(parseToolJson(await callTool('studio_material_set', { target: state.boxId, patch: { thinWalled: true, roughness: 0.35 } }), 'studio_material_set').ok, true);
        const matLive = await cdp.evalAsync(`(() => {
          const m = window.sceneManager.findObjectByName(${JSON.stringify(boxName)});
          const mat = Array.isArray(m?.material) ? m.material[0] : m?.material;
          return mat ? { r: mat.color?.r, g: mat.color?.g, roughness: mat.roughness, thinWalled: Boolean(mat.userData?.thinWalled) } : null;
        })()`);
        assert.ok(matLive && matLive.r > 0.5 && matLive.g < 0.08 && matLive.thinWalled === true && Math.abs(matLive.roughness - 0.35) < 1e-4);

        const valRes = parseToolJson(await callTool('studio_material_validate', { target: state.boxId }), 'studio_material_validate');
        assert.equal(valRes.ok, true);
        assert.ok(typeof valRes.data?.checks === 'number' && valRes.data.checks > 0 && Array.isArray(valRes.data?.materials));
      },
    },
    {
      tools: ['studio_material_ingest', 'studio_uv_unwrap', 'studio_decal_project'],
      async run(callTool) {
        assert.equal(await cdp.evalAsync(`(() => { const m = window.sceneManager.findObjectByName(${JSON.stringify(boxName)}); m.geometry.deleteAttribute('uv'); return !m.geometry.attributes.uv; })()`), true);
        assert.equal(parseToolJson(await callTool('studio_uv_unwrap', { agent_id: state.boxId, method: 'xatlas' }), 'studio_uv_unwrap').ok, true);
        const uvStats = await cdp.evalAsync(`(() => {
          const uv = window.sceneManager.findObjectByName(${JSON.stringify(boxName)})?.geometry?.attributes?.uv;
          if (!uv || uv.count === 0) return null;
          let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity, finite = true;
          for (let i = 0; i < uv.count; i += 1) {
            const u = uv.getX(i), v = uv.getY(i);
            if (!Number.isFinite(u) || !Number.isFinite(v)) { finite = false; break; }
            if (u < minU) minU = u; if (u > maxU) maxU = u;
            if (v < minV) minV = v; if (v > maxV) maxV = v;
          }
          return { count: uv.count, finite, area: (maxU - minU) * (maxV - minV) };
        })()`);
        assert.ok(uvStats && uvStats.count > 0 && uvStats.finite && uvStats.area > 1e-3);

        const texRes = parseToolJson(await callTool('studio_agent_call', { method: 'assets.loadTexture', args: [makeTinyPngDataUrl(), { type: 'texture', colorSpace: 'srgb', name: `${prefix}_Tex` }] }), 'assets.loadTexture');
        assert.equal(texRes.ok, true);
        state.textureId = texRes.data?.textureId;
        assert.ok(state.textureId);

        assert.equal(parseToolJson(await callTool('studio_material_ingest', { target: state.boxId, maps: { baseColor: state.textureId } }), 'studio_material_ingest').ok, true);
        assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName(${JSON.stringify(boxName)})?.material?.map)`), true);

        const topFace = await cdp.evalAsync(`(() => {
          const m = window.sceneManager.findObjectByName(${JSON.stringify(boxName)});
          m.updateWorldMatrix(true, true);
          const b = new window.THREE.Box3().setFromObject(m);
          return [Number(((b.min.x + b.max.x) / 2).toFixed(3)), Number(b.max.y.toFixed(3)), Number(((b.min.z + b.max.z) / 2).toFixed(3))];
        })()`);
        const beforeCount = await cdp.evalAsync(`window.sceneManager.getAllObjects().length`);
        assert.equal(parseToolJson(await callTool('studio_decal_project', {
          mesh_agent_id: state.boxId, texture_id: state.textureId, position: topFace, normal: [0, 1, 0], size: [0.8, 0.8, 0.8], options: { bake: false },
        }), 'studio_decal_project').ok, true);
        assert.ok((await cdp.evalAsync(`window.sceneManager.getAllObjects().length`)) > beforeCount);
      },
    },
    {
      tools: ['studio_shader_graph'],
      async run(callTool) {
        const nodes = parseToolJson(await callTool('studio_shader_graph', { action: 'list_node_types' }), 'shader.list_node_types');
        assert.equal(nodes.ok, true);
        assert.ok((nodes.data?.nodeTypes?.length || 0) >= 14);
        assert.equal(parseToolJson(await callTool('studio_shader_graph', { action: 'create', agent_id: state.boxId }), 'shader.create').ok, true);
        assert.equal(parseToolJson(await callTool('studio_shader_graph', { action: 'compile', agent_id: state.boxId }), 'shader.compile').ok, true);
        assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName(${JSON.stringify(boxName)})?.material?.userData?.shaderGraphJson)`), true);
      },
    },
    {
      tools: ['studio_paint_layers'],
      async run(callTool) {
        assert.equal(parseToolJson(await callTool('studio_paint_layers', { action: 'status', agent_id: state.boxId }), 'paintLayer.status').ok, true);
        assert.equal(parseToolJson(await callTool('studio_paint_layers', { action: 'ensure_slot', agent_id: state.boxId, slot: 'baseColor', options: { width: 32, height: 32 } }), 'paintLayer.ensure_slot').ok, true);
        assert.equal(parseToolJson(await callTool('studio_paint_layers', { action: 'add_layer', agent_id: state.boxId, slot: 'baseColor', options: { name: `${prefix}_StrokeLayer` } }), 'paintLayer.add_layer').ok, true);
        assert.equal(parseToolJson(await callTool('studio_paint_layers', { action: 'stroke', agent_id: state.boxId, slot: 'baseColor', options: { points: [[0.2, 0.5], [0.8, 0.5]], radius: 0.25, color: '#ff1100', opacity: 1.0 } }), 'paintLayer.stroke').ok, true);
        assert.equal(parseToolJson(await callTool('studio_paint_layers', { action: 'composite', agent_id: state.boxId, slot: 'baseColor' }), 'paintLayer.composite').ok, true);

        const paintStats = await cdp.evalAsync(`(async () => {
          const { getPaintLayerStack } = await import('/js/core/paint-layers.js');
          const m = window.sceneManager.findObjectByName(${JSON.stringify(boxName)});
          const mat = Array.isArray(m?.material) ? m.material[0] : m?.material;
          const slot = getPaintLayerStack(mat)?.getSlot?.('baseColor');
          const canvas = slot?.composite?.canvas;
          const data = canvas ? canvas.getContext('2d').getImageData(0, 0, slot.width, slot.height).data : slot?.composite?.data;
          if (!data || !data.length) return null;
          let redPixels = 0;
          for (let i = 0; i < data.length; i += 4) if (data[i] > 180 && data[i + 1] < 80 && data[i + 3] > 200) redPixels += 1;
          return { layers: slot?.layers?.length || 0, len: data.length, redPixels };
        })()`);
        assert.ok(paintStats && paintStats.layers >= 1 && paintStats.redPixels > 0, `PaintLayerStack stroke failed: ${JSON.stringify(paintStats)}`);
      },
    },
    {
      tools: ['studio_texture_bake'],
      async run(callTool) {
        const modes = parseToolJson(await callTool('studio_texture_bake', { action: 'list_modes' }), 'bake.list_modes');
        assert.equal(modes.ok, true);
        assert.ok((modes.data?.modes?.length || 0) >= 8);

        const floorCreate = parseToolJson(await callTool('studio_agent_call', {
          method: 'object.create',
          args: [{ type: 'plane', name: aoFloorName, position: [8, 0, 0], rotation: [-Math.PI / 2, 0, 0], dimensions: { width: 4, height: 4 } }],
        }), 'object.create(AoFloor)');
        assert.equal(floorCreate.ok, true);
        const occCreate = parseToolJson(await callTool('studio_agent_call', {
          method: 'object.create',
          args: [{ type: 'cube', name: aoBlockName, position: [8, 0.72, 0], dimensions: { width: 1.8, height: 1.4, depth: 1.8 } }],
        }), 'object.create(AoBlock)');
        assert.equal(occCreate.ok, true);

        assert.equal(parseToolJson(await callTool('studio_texture_bake', {
          action: 'map', agent_id: floorCreate.data.agentId, mode: 'ao', options: { width: 32, height: 32, samples: 16, margin: 2 },
        }), 'bake.map').ok, true);

        const aoStats = await cdp.evalAsync(`(async () => {
          const { getPaintLayerStack } = await import('/js/core/paint-layers.js');
          const m = window.sceneManager.findObjectByName(${JSON.stringify(aoFloorName)});
          const mat = Array.isArray(m?.material) ? m.material[0] : m?.material;
          const slot = getPaintLayerStack(mat)?.getSlot?.('ao');
          const canvas = slot?.composite?.canvas;
          const data = canvas ? canvas.getContext('2d').getImageData(0, 0, slot.width, slot.height).data : slot?.composite?.data;
          if (!data || !data.length) return null;
          let min = 255, max = 0;
          const distinct = new Set();
          for (let i = 0; i < data.length; i += 4) { const v = data[i]; if (v < min) min = v; if (v > max) max = v; distinct.add(v); }
          return { width: slot?.width || 0, height: slot?.height || 0, len: data.length, min, max, contrast: max - min, distinct: distinct.size, hasCanvas: Boolean(canvas) };
        })()`);
        assert.ok(aoStats && aoStats.hasCanvas && aoStats.width === 32 && aoStats.height === 32 && aoStats.len === 4096);
        assert.ok(aoStats.contrast >= 25 && aoStats.distinct >= 4 && aoStats.min < 200 && aoStats.max > 200,
          `AO bake lacks real occlusion contrast: ${JSON.stringify(aoStats)}`);
      },
    },
  ];
}

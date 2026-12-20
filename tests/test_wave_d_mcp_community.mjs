import { glb1024 } from './track4/glb-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMUNITY_FEATURED_ITEMS, mergeCommunityItems } from '../js/cloud/community-seed.js';
import { MCP_TOOLS, handleMcpEndpoint } from '../cloudflare/mcp-endpoint.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}

await test('Track C3: COMMUNITY_FEATURED_ITEMS has 6 real shipped GLBs with exact disk sizeBytes', () => {
  assert.equal(COMMUNITY_FEATURED_ITEMS.length, 6);
  for (const item of COMMUNITY_FEATURED_ITEMS) {
    assert.ok(item.id && item.title && item.license && item.category);
    const rel = String(item.url || '').replace(/^\.\//, '');
    const full = path.join(ROOT, rel);
    assert.equal(fs.existsSync(full), true, `Missing asset on disk: ${rel}`);
    const stat = fs.statSync(full);
    assert.equal(item.sizeBytes, stat.size, `Size mismatch for ${rel}: expected ${stat.size}, got ${item.sizeBytes}`);
  }

  const remote = [
    { id: 'featured-bot-cc0', title: 'Custom Bot Override', category: 'characters', tags: ['custom'], description: 'remote', authorName: 'User1' },
    { id: 'user-asset-1', title: 'Dragon Sword', category: 'props', tags: ['weapon'], description: 'community prop', authorName: 'CreatorA' },
  ];
  const mergedAll = mergeCommunityItems(remote, { sourceFilter: 'all' });
  assert.equal(mergedAll.length, 7, 'Deduplicates featured-bot-cc0 and preserves user-asset-1 + 5 remaining featured');
  assert.equal(mergedAll[0].id, 'featured-bot-cc0');
  assert.equal(mergedAll[0].title, 'Custom Bot Override');

  const onlyFeatured = mergeCommunityItems(remote, { sourceFilter: 'featured' });
  assert.equal(onlyFeatured.length, 6);
  assert.ok(onlyFeatured.every((x) => x.isFeatured === true));

  const onlyCommunity = mergeCommunityItems(remote, { sourceFilter: 'community' });
  assert.equal(onlyCommunity.length, 2);

  const archItems = mergeCommunityItems([], { category: 'architecture' });
  assert.equal(archItems.length, 1);
  assert.equal(archItems[0].id, 'featured-stained-glass');
  assert.equal(archItems[0].license, 'CC-BY-4.0');
  assert.equal(archItems[0].authorName, 'Thomas Flynn');

  // AUD-SEC-15: Commercial closed-source license & 0% prod sourcemaps
  const licenseText = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
  assert.ok(licenseText.includes('All Rights Reserved'), 'LICENSE must be proprietary All Rights Reserved');
  assert.ok(!licenseText.includes('MIT License'), 'LICENSE must not grant MIT license to closed-source studio');
  const viteSrc = fs.readFileSync(path.join(ROOT, 'vite.config.js'), 'utf8');
  assert.ok(viteSrc.includes('sourcemap: false'), 'vite.config.js must explicitly disable production sourcemaps');

  const searchHorse = mergeCommunityItems([], { q: 'quadruped' });
  assert.equal(searchHorse.length, 1);
  assert.equal(searchHorse[0].id, 'featured-horse-cc0');
});

await test('MCP Parity: studio_mcp.py (@mcp.tool) and cloudflare/mcp-endpoint.js expose identical 40 tools', () => {
  const cfNames = MCP_TOOLS.map((t) => t.name);
  assert.equal(cfNames.length, 40, `Expected 40 Cloudflare MCP tools, got ${cfNames.length}`);
  assert.equal(new Set(cfNames).size, 40, 'Duplicate Cloudflare MCP tool names detected');

  const pySrc = fs.readFileSync(path.join(ROOT, 'studio_mcp.py'), 'utf8');
  const pyMatches = [...pySrc.matchAll(/@mcp\.tool\(\)\s*(?:async\s+)?def\s+([a-zA-Z0-9_]+)\s*\(/g)];
  const pyNames = pyMatches.map((m) => m[1]);
  assert.equal(pyNames.length, 40, `Expected 40 studio_mcp.py tools, got ${pyNames.length}`);
  assert.deepEqual([...pyNames].sort(), [...cfNames].sort());
});

await test('Agent Manifest & Agent API declare and expose all new Wave D + Sculpt/Paint/Inspect capabilities', () => {
  const manifestSrc = fs.readFileSync(path.join(ROOT, 'js/agent/agent-manifest.js'), 'utf8');
  const apiSrc = fs.readFileSync(path.join(ROOT, 'js/agent/agent-api.js'), 'utf8');

  const newIds = [
    'history.snapshot', 'history.jumpTo', 'history.memory', 'history.clear',
    'render.pathtrace', 'render.setShading', 'render.setLookDev',
    'export.glb',
    'physics.status', 'physics.configure', 'physics.setBody', 'physics.step',
    'preferences.get', 'preferences.update',
    'community.list',
    'observe.inspectSheet', 'sculpt.buildClay', 'sculpt.fuseMeshes', 'sculpt.smoothMesh', 'sculpt.removeIslands', 'sculpt.diagnose', 'paint.strokePaths',
  ];
  for (const id of newIds) {
    assert.ok(manifestSrc.includes(`'${id}'`) || manifestSrc.includes(`"${id}"`), `Missing manifest definition for ${id}`);
  }

  for (const ns of ['history', 'render', 'export: exportNs', 'physics', 'preferences', 'community']) {
    assert.ok(apiSrc.includes(ns), `Missing agent API namespace wiring: ${ns}`);
  }
  assert.ok(apiSrc.includes('thinWalled'), 'agent material.set/info must support thinWalled');
  assert.ok(apiSrc.includes('thickness'), 'agent material.set/info must support thickness');
});

await test('Cloudflare /mcp routes all expanded Wave D tools cleanly via BRIDGE_HUB', async () => {
  const dispatched = [];
  const fakeEnv = {
    BRIDGE_HUB: {
      getByName() {
        return {
          async fetch(req) {
            const payload = await req.json();
            dispatched.push(payload);
            if (payload.action === 'export') {
              return Response.json({
                success: true,
                format: payload.format,
                content: glb1024,
                isBase64: true,
                compressionStats: { rawBytes: 2048, compressedBytes: 1024, savingsPct: 50 },
              });
            }
            if (payload.action === 'agent' && payload.method === 'render.pathtrace') {
              return Response.json({
                ok: true,
                data: {
                  width: 320,
                  height: 240,
                  samples: 16,
                  engine: 'rust',
                  tonemap: 'false_color',
                  ms: 42,
                  meshCount: 2,
                  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
                },
              });
            }
            if (payload.action === 'agent' && payload.method === 'observe.inspectSheet') {
              return Response.json({
                ok: true,
                data: {
                  preset: 'sculpt_qa',
                  width: 1536,
                  height: 1024,
                  agentId: 'obj_1',
                  panels: [{ label: '1. FRONT (0°)' }],
                  diagnostics: { verts: 1200, connectedComponents: { total: 1 }, warnings: [] },
                  comparison: null,
                  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
                },
              });
            }
            return Response.json({ ok: true, success: true, data: { mocked: true, method: payload.method || payload.action } });
          },
        };
      },
    },
  };

  const rpc = async (name, args = {}) => {
    const resp = await handleMcpEndpoint(
      new Request('https://hunger.id.vn/mcp?session=demo_wave_d', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      fakeEnv,
      new URL('https://hunger.id.vn/mcp')
    );
    return resp.json();
  };

  const pt = await rpc('studio_render_pathtrace', { samples: 16, tonemap: 'false_color', engine: 'rust' });
  assert.equal(pt.result.isError, undefined);
  assert.equal(pt.result.content[0].type, 'image');
  assert.equal(pt.result.content[0].mimeType, 'image/png');
  assert.ok(pt.result.content[1].text.includes('false_color'));

  const exp = await rpc('studio_export_model', { format: 'glb', compression: 'quantize_webp', max_texture_size: 512 });
  const expJson = JSON.parse(exp.result.content[0].text);
  assert.equal(expJson.compressionStats.savingsPct, 50);

  await rpc('studio_material_set', { target: 'obj_1', patch: { thinWalled: true, transmission: 0.95 } });
  await rpc('studio_history_jump', { action: 'jump', index: 3 });
  await rpc('studio_set_lookdev', { shading_mode: 'material', raster_preset: 'studio', false_color: true });
  await rpc('studio_physics_control', { action: 'step', frames: 60, bake: true });
  await rpc('studio_preferences', { action: 'update', patch: { theme: 'obsidian-high-contrast' } });
  await rpc('studio_community_list', { category: 'characters' });
  await rpc('studio_list_agent_tools', { query: 'pathtrace' });
  await rpc('studio_sculpt_control', { action: 'build_clay', primitives: [{ type: 'sphere', center: [0, 0, 0], radius: 0.5 }] });
  await rpc('studio_sculpt_control', { action: 'diagnose', agent_id: 'obj_1' });
  await rpc('studio_paint_control', { action: 'stroke_paths', agent_id: 'obj_1', paths: [{ points: [[0, 0, 0]], color: '#ff8800', radius: 0.05 }] });
  const insp = await rpc('studio_inspect_visual', { preset: 'sculpt_qa', agent_id: 'obj_1' });
  assert.equal(insp.result.content[0].type, 'image');
  assert.equal(insp.result.content[0].mimeType, 'image/png');
  const inspMeta = JSON.parse(insp.result.content[1].text);
  assert.equal(inspMeta.diagnostics.verts, 1200);

  const methods = dispatched.map((d) => d.method || d.action);
  for (const m of [
    'render.pathtrace', 'export', 'material.set', 'history.jumpTo',
    'render.setShading', 'render.setLookDev', 'physics.step',
    'preferences.update', 'community.list', 'docs.search',
    'sculpt.buildClay', 'sculpt.diagnose', 'paint.strokePaths', 'observe.inspectSheet',
  ]) {
    assert.ok(methods.includes(m), `Expected dispatched call for ${m}, got [${methods.join(', ')}]`);
  }
});

console.log(`Passed ${passed} Wave D checks.`);

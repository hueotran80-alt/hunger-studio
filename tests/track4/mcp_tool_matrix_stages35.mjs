/**
 * Track 4.6.1 Shared Public MCP Tool Matrix — Stages 3, 4 & 5 (20 remaining tools = 43/43 total).
 * Enforces real RGBA visual checks (AgX vs False Color, Inspect panels), real GLTFLoader+MeshoptDecoder,
 * mandatory Bot_CC0 Walk/Idle play/seek/stop verification, and isolated temp save_path hygiene.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ROOT } from './test_helpers.mjs';
import { runSceneIntelMcpChecks } from './mcp_scene_intel_e2e.mjs';
import {
  decodePngStatsInChrome,
  comparePngPairInChrome,
  assertPathtracePairValid,
  assertInspectSheetValid,
  parseAndVerifyGlbInChrome,
} from './visual_assertions.mjs';
import { extractText, extractImage, parseToolJson } from './mcp_tool_matrix.mjs';

export function buildStages3To5Steps({ transport, cdp, prefix, state, tmpDirRel = '' }) {
  const camName = `${prefix}_Cam`;
  const sculptName = `${prefix}_SculptTorus`;
  const editName = `${prefix}_EditBox`;
  const modName = `${prefix}_ModBox`;
  const physFloorName = `${prefix}_PhysFloor`;
  const physBodyName = `${prefix}_PhysBall`;

  return [
    // ================= STAGE 3: Camera, LookDev, PathTrace & Video (6) =================
    {
      tools: ['studio_camera_create', 'studio_camera_list', 'studio_camera_frame'],
      async run(callTool) {
        const created = parseToolJson(
          await callTool('studio_camera_create', { options: { name: camName, position: [0, 1, 3], target: [0, 0, 0] } }),
          'studio_camera_create',
        );
        assert.equal(created.ok, true, JSON.stringify(created));
        const camId = created.data?.agentId;
        assert.ok(camId);

        const list = parseToolJson(await callTool('studio_camera_list', {}), 'studio_camera_list');
        assert.equal(list.ok, true);
        assert.ok(list.data?.some((c) => c.name === camName), `${camName} missing from studio_camera_list`);

        const farTarget = parseToolJson(await callTool('studio_agent_call', {
          method: 'object.create',
          args: [{ type: 'cube', name: `${prefix}_FarTarget`, position: [14, 3, -8], dimensions: { size: 2 } }],
        }), 'object.create(FarTarget)');
        assert.equal(farTarget.ok, true);
        const beforePos = await cdp.evalAsync(`(() => { const c = window.sceneManager.findObjectByName(${JSON.stringify(camName)}); return c ? [c.position.x, c.position.y, c.position.z] : null; })()`);
        assert.equal(parseToolJson(await callTool('studio_camera_frame', { agent_id: camId, target_ids: [farTarget.data.agentId] }), 'studio_camera_frame').ok, true);
        const afterPos = await cdp.evalAsync(`(() => { const c = window.sceneManager.findObjectByName(${JSON.stringify(camName)}); return c ? [c.position.x, c.position.y, c.position.z] : null; })()`);
        assert.ok(Math.hypot(afterPos[0] - beforePos[0], afterPos[1] - beforePos[1], afterPos[2] - beforePos[2]) > 2.0);
      },
    },
    {
      tools: ['studio_set_lookdev', 'studio_render_pathtrace'],
      async run(callTool) {
        assert.equal(parseToolJson(await callTool('studio_set_lookdev', { false_color: true }), 'studio_set_lookdev(true)').ok, true);
        assert.equal(await cdp.evalAsync(`window.app?.preferredPathTraceTonemap`), 'false_color');

        const fcArgs = {
          samples: 2, width: 64, height: 64, engine: 'rust', tonemap: 'false_color', denoise: false,
          ...(transport === 'python' && tmpDirRel ? { save_path: path.join(tmpDirRel, `pt_${prefix}_fc.png`) } : {}),
        };
        const fcResp = await callTool('studio_render_pathtrace', fcArgs);
        assert.notEqual(fcResp.result?.isError, true, extractText(fcResp));
        const fcImg = extractImage(fcResp);
        assert.ok(fcImg && fcImg.data.length > 50, 'false_color pathtrace missing image');

        assert.equal(parseToolJson(await callTool('studio_set_lookdev', { false_color: false }), 'studio_set_lookdev(false)').ok, true);
        assert.notEqual(await cdp.evalAsync(`window.app?.preferredPathTraceTonemap`), 'false_color');

        const agxArgs = {
          samples: 2, width: 64, height: 64, engine: 'rust', tonemap: 'agx', denoise: false,
          ...(transport === 'python' && tmpDirRel ? { save_path: path.join(tmpDirRel, `pt_${prefix}_agx.png`) } : {}),
        };
        const agxResp = await callTool('studio_render_pathtrace', agxArgs);
        assert.notEqual(agxResp.result?.isError, true, extractText(agxResp));
        const agxImg = extractImage(agxResp);
        assert.ok(agxImg && agxImg.data.length > 50, 'agx pathtrace missing image');

        // Decode REAL RGBA pixels in Chromium and verify AgX vs False Color luminance, contrast & tonemap diff
        const [{ stats: agxStats }, { stats: fcStats }, diff] = await Promise.all([
          decodePngStatsInChrome(cdp, agxImg.data),
          decodePngStatsInChrome(cdp, fcImg.data),
          comparePngPairInChrome(cdp, agxImg.data, fcImg.data),
        ]);
        assert.equal(agxStats.width, 64);
        assert.equal(agxStats.height, 64);
        assert.equal(fcStats.width, 64);
        assert.equal(fcStats.height, 64);
        assertPathtracePairValid(agxStats, fcStats, diff, `pathtrace(${transport})`);
      },
    },
    {
      tools: ['studio_video_lookdev'],
      async run(callTool) {
        const presets = parseToolJson(await callTool('studio_video_lookdev', { action: 'lookdev_presets' }), 'video_lookdev.presets');
        assert.equal(presets.ok, true);
        assert.ok(presets.data?.presets?.some((p) => p.id === 'studio_product'));
        const st = parseToolJson(await callTool('studio_video_lookdev', { action: 'video_status' }), 'video_lookdev.status');
        assert.equal(st.ok, true);
        assert.equal(st.data?.locked, false);
        assert.equal(parseToolJson(await callTool('studio_video_lookdev', { action: 'video_probe' }), 'video_lookdev.probe').ok, true);
      },
    },

    // ================= STAGE 4: Sculpt, Paint, Inspect, Edit, Modifiers, CAD & Diag (7) =================
    {
      tools: ['studio_sculpt_control', 'studio_paint_control'],
      async run(callTool) {
        const created = parseToolJson(await callTool('studio_agent_call', {
          method: 'object.create',
          args: [{ type: 'torus', name: sculptName, position: [-5, 1, 0], dimensions: { radius: 1.0, tube: 0.35, radialSegments: 10, tubularSegments: 16 } }],
        }), 'object.create(SculptTorus)');
        assert.equal(created.ok, true);
        const sid = created.data.agentId;
        const initTris = await cdp.evalAsync(`(() => { const g = window.sceneManager.findObjectByName(${JSON.stringify(sculptName)})?.geometry; return g?.index ? g.index.count / 3 : (g?.attributes?.position?.count || 0) / 3; })()`);

        assert.equal(parseToolJson(await callTool('studio_sculpt_control', { action: 'diagnose', agent_id: sid }), 'sculpt.diagnose').ok, true);
        assert.equal(parseToolJson(await callTool('studio_sculpt_control', { action: 'subdivide', agent_id: sid, options: { levels: 1, smooth: false } }), 'sculpt.subdivide').ok, true);
        const beforeSmooth = await cdp.evalAsync(`(() => {
          const g = window.sceneManager.findObjectByName(${JSON.stringify(sculptName)})?.geometry;
          const pos = g?.attributes?.position;
          const tris = g?.index ? g.index.count / 3 : (pos?.count || 0) / 3;
          return { tris, sample: pos ? Array.from(pos.array.slice(0, Math.min(60, pos.array.length))) : [] };
        })()`);
        assert.ok(beforeSmooth.tris > initTris, `sculpt subdivide did not increase triangles (${beforeSmooth.tris} <= ${initTris})`);

        assert.equal(parseToolJson(await callTool('studio_sculpt_control', { action: 'smooth_mesh', agent_id: sid, options: { iterations: 3 } }), 'sculpt.smooth_mesh').ok, true);
        const deltaL2 = await cdp.evalAsync(`(() => {
          const pos = window.sceneManager.findObjectByName(${JSON.stringify(sculptName)})?.geometry?.attributes?.position;
          const prev = ${JSON.stringify(beforeSmooth.sample)};
          let sum = 0;
          for (let i = 0; i < prev.length && i < pos.array.length; i += 1) { const d = pos.array[i] - prev[i]; sum += d * d; }
          return Math.sqrt(sum);
        })()`);
        assert.ok(deltaL2 > 1e-4, `sculpt smooth_mesh did not move vertices (deltaL2=${deltaL2})`);

        assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName(${JSON.stringify(sculptName)})?.geometry?.attributes?.color)`), false);
        assert.equal(parseToolJson(await callTool('studio_paint_control', { action: 'curvature_tint', agent_id: sid, options: { cavityStrength: 0.7 } }), 'paint.curvature_tint').ok, true);
        const colorDistinct = await cdp.evalAsync(`(() => {
          const c = window.sceneManager.findObjectByName(${JSON.stringify(sculptName)})?.geometry?.attributes?.color;
          if (!c || c.count === 0) return 0;
          const s = new Set();
          for (let i = 0; i < c.count; i += 1) s.add(Math.round(c.getX(i) * 100));
          return s.size;
        })()`);
        assert.ok(colorDistinct >= 2, `curvature_tint must produce >= 2 distinct vertex colors, got ${colorDistinct}`);
      },
    },
    {
      tools: ['studio_inspect_visual'],
      async run(callTool) {
        const inspectArgs = {
          preset: 'turnaround', agent_id: state.boxId, width: 512, height: 512,
          ...(transport === 'python' && tmpDirRel ? { save_path: path.join(tmpDirRel, `inspect_${prefix}.png`) } : {}),
        };
        const resp = await callTool('studio_inspect_visual', inspectArgs);
        assert.notEqual(resp.result?.isError, true, extractText(resp));
        const img = extractImage(resp);
        assert.ok(img && img.data.length > 100, 'studio_inspect_visual missing PNG image');
        const meta = parseToolJson(resp, 'studio_inspect_visual');
        const metaPanels = meta.panels || meta.data?.panels;
        const { stats, panels } = await decodePngStatsInChrome(cdp, img.data, { gridPanels: true });
        assertInspectSheetValid(stats, panels, metaPanels, `inspect_visual(${transport})`);
      },
    },
    {
      tools: ['studio_edit_control'],
      async run(callTool) {
        const created = parseToolJson(await callTool('studio_agent_call', {
          method: 'object.create',
          args: [{ type: 'cube', name: editName, position: [-9, 1, 0], dimensions: { size: 1.5 } }],
        }), 'object.create(EditBox)');
        assert.equal(created.ok, true);
        const eid = created.data.agentId;

        assert.equal(parseToolJson(await callTool('studio_edit_control', { action: 'status' }), 'edit.status').ok, true);
        assert.equal(parseToolJson(await callTool('studio_edit_control', { action: 'enter', agent_id: eid }), 'edit.enter').ok, true);
        assert.equal(parseToolJson(await callTool('studio_edit_control', {
          action: 'select', options: { selectionMode: 'face', region: { mode: 'normal', normal: [0, 1, 0], angleLimit: 25 } },
        }), 'edit.select').ok, true);
        assert.equal(parseToolJson(await callTool('studio_edit_control', { action: 'extrude', options: { distance: 0.5 } }), 'edit.extrude').ok, true);
        assert.equal(parseToolJson(await callTool('studio_edit_control', { action: 'exit' }), 'edit.exit').ok, true);

        const tris = await cdp.evalAsync(`(() => { const g = window.sceneManager.findObjectByName(${JSON.stringify(editName)})?.geometry; return g?.index ? g.index.count / 3 : (g?.attributes?.position?.count || 0) / 3; })()`);
        assert.ok(tris > 12, `edit extrude did not increase triangle count (${tris})`);
      },
    },
    {
      tools: ['studio_modifier_control'],
      async run(callTool) {
        const created = parseToolJson(await callTool('studio_agent_call', {
          method: 'object.create',
          args: [{ type: 'cube', name: modName, position: [-13, 1, 0], dimensions: { size: 1.5 } }],
        }), 'object.create(ModBox)');
        assert.equal(created.ok, true);
        const mid = created.data.agentId;

        assert.equal(parseToolJson(await callTool('studio_modifier_control', { action: 'types' }), 'modifier.types').ok, true);
        assert.equal(parseToolJson(await callTool('studio_modifier_control', {
          action: 'add', agent_id: mid, modifier_type: 'bevel', params: { amount: 0.1, segments: 2 },
        }), 'modifier.add').ok, true);

        const afterMod = await cdp.evalAsync(`(() => {
          const m = window.sceneManager.findObjectByName(${JSON.stringify(modName)});
          const g = m?.geometry;
          const tris = g?.index ? g.index.count / 3 : (g?.attributes?.position?.count || 0) / 3;
          return { tris, stackLen: m?.userData?.modifierStack?.length || 0 };
        })()`);
        assert.ok(afterMod.tris > 12 && afterMod.stackLen === 1);

        assert.equal(parseToolJson(await callTool('studio_history_jump', { action: 'undo' }), 'undo(modifier)').ok, true);
        const afterUndo = await cdp.evalAsync(`(() => {
          const m = window.sceneManager.findObjectByName(${JSON.stringify(modName)});
          const g = m?.geometry;
          const tris = g?.index ? g.index.count / 3 : (g?.attributes?.position?.count || 0) / 3;
          return { tris, stackLen: m?.userData?.modifierStack?.length || 0 };
        })()`);
        assert.equal(afterUndo.tris, 12);
        assert.equal(afterUndo.stackLen, 0);
      },
    },
    {
      tools: ['studio_cad_control'],
      async run(callTool) {
        const st = parseToolJson(await callTool('studio_cad_control', { action: 'status' }), 'cad.status');
        assert.equal(st.ok, true);
        assert.equal(st.data?.lgplIsolated, true);

        const prim = parseToolJson(await callTool('studio_cad_control', {
          action: 'primitive', options: { primitive: 'box', width: 2, height: 1, depth: 1, name: `${prefix}_CadBox` },
        }), 'cad.primitive');
        assert.equal(prim.ok, true);
        const cadId = prim.data?.agentId;
        assert.ok(cadId);
        assert.equal(await cdp.evalAsync(`Boolean(window.sceneManager.findObjectByName(${JSON.stringify(`${prefix}_CadBox`)})?.geometry?.userData?.occtBrep)`), true);

        assert.equal(parseToolJson(await callTool('studio_cad_control', { action: 'fillet', agent_id: cadId, options: { radius: 0.08 } }), 'cad.fillet').ok, true);
        const step = parseToolJson(await callTool('studio_cad_control', { action: 'export_step', agent_id: cadId }), 'cad.export_step');
        assert.equal(step.ok, true);
        const stepText = String(step.data?.stepText || '');
        assert.ok(stepText.includes('ISO-10303-21;') && /^#\d+\s*=/m.test(stepText), 'Invalid STEP B-Rep output');
      },
    },
    {
      tools: ['studio_diag_control'],
      async run(callTool) {
        assert.equal(parseToolJson(await callTool('studio_diag_control', { action: 'diag_budget' }), 'diag.budget').ok, true);
        assert.equal(parseToolJson(await callTool('studio_diag_control', { action: 'diag_scene' }), 'diag.scene').ok, true);
        const col = parseToolJson(await callTool('studio_diag_control', { action: 'collection_create', name: `${prefix}_Col` }), 'diag.collection_create');
        assert.equal(col.ok, true);
        assert.ok(col.data?.collectionId);
        const lod = parseToolJson(await callTool('studio_diag_control', { action: 'lod_enable', agent_id: state.boxId }), 'diag.lod_enable');
        assert.equal(lod.ok, true);
        assert.equal(lod.data?.managed, true);
        assert.equal(parseToolJson(await callTool('studio_diag_control', { action: 'lod_disable', agent_id: state.boxId }), 'diag.lod_disable').ok, true);
        await runSceneIntelMcpChecks({ callTool, cdp, prefix, camId: state.camId || null });
      },
    },

    // ================= STAGE 5: Rig, Anim (mandatory Walk/Idle), Timeline, Physics, Export (GLTFLoader), Cloud & Embed (7) =================
    {
      tools: ['studio_rig_control', 'studio_animation_control', 'studio_timeline_control'],
      async run(callTool) {
        const imported = parseToolJson(await callTool('studio_agent_call', {
          method: 'assets.importURL',
          args: ['/models/Bot_CC0.glb', { name: `${prefix}_Bot`, type: 'glb' }],
        }), 'assets.importURL(Bot_CC0)');
        assert.equal(imported.ok, true, JSON.stringify(imported));
        const botId = imported.data?.agentId;
        assert.ok(botId);

        assert.equal(parseToolJson(await callTool('studio_rig_control', { action: 'status', agent_id: botId }), 'rig.status').ok, true);
        const bones = parseToolJson(await callTool('studio_rig_control', { action: 'list_bones', agent_id: botId }), 'rig.list_bones');
        assert.equal(bones.ok, true);
        assert.ok((bones.data?.bones?.length || 0) >= 18);
        const saved = parseToolJson(await callTool('studio_rig_control', { action: 'save_custom_pose', agent_id: botId, options: { name: `${prefix}_Pose` } }), 'rig.save_custom_pose');
        assert.equal(saved.ok, true);
        assert.ok(saved.data?.poseKey);
        assert.equal(parseToolJson(await callTool('studio_rig_control', { action: 'delete_custom_pose', agent_id: botId, options: { poseKey: saved.data.poseKey } }), 'rig.delete_custom_pose').ok, true);

        // Mandatory Bot_CC0 Walk & Idle clips + real play -> seek bone delta -> stop state check (NO conditional skip!)
        const clips = parseToolJson(await callTool('studio_animation_control', { action: 'clips', agent_id: botId }), 'anim.clips');
        assert.equal(clips.ok, true);
        const clipList = Array.isArray(clips.data) ? clips.data : [];
        const walkClip = clipList.find((c) => /walk/i.test(String(c.name || '')));
        const idleClip = clipList.find((c) => /idle/i.test(String(c.name || '')));
        assert.ok(walkClip && idleClip, `Bot_CC0 must expose Walk and Idle clips, got: ${JSON.stringify(clipList.map((c) => c.name))}`);

        const readBotBoneQuats = () => cdp.evalAsync(`(() => {
          const root = window.sceneManager.findObjectByName(${JSON.stringify(`${prefix}_Bot`)});
          const quats = [];
          root?.traverse((o) => { if (o.isBone) quats.push(o.quaternion.x, o.quaternion.y, o.quaternion.z, o.quaternion.w); });
          return quats;
        })()`);
        const sumDiff = (a, b) => {
          let d = 0;
          for (let i = 0; i < a.length && i < b.length; i += 1) d += Math.abs(b[i] - a[i]);
          return d;
        };

        assert.equal(parseToolJson(await callTool('studio_animation_control', { action: 'play', agent_id: botId, clip: walkClip.clipId || walkClip.name, loop: true }), 'anim.play').ok, true);
        assert.equal(parseToolJson(await callTool('studio_animation_control', { action: 'seek', agent_id: botId, time: 0.0 }), 'anim.seek(0)').ok, true);
        const qAt0 = await readBotBoneQuats();
        assert.ok(qAt0.length >= 72, `Expected >= 18 bones (72 quat floats) on Bot_CC0, got ${qAt0.length}`);

        assert.equal(parseToolJson(await callTool('studio_animation_control', { action: 'seek', agent_id: botId, time: 0.35 }), 'anim.seek(0.35)').ok, true);
        const qAt35 = await readBotBoneQuats();
        assert.ok(sumDiff(qAt0, qAt35) > 0.05, `Walk seek(0 -> 0.35) did not deform skeleton bones (delta=${sumDiff(qAt0, qAt35)})`);

        // Confirm animation is actively advancing across real render frames while playing (SwiftShader-safe)
        let qPlaying = qAt35;
        for (let attempt = 0; attempt < 12; attempt += 1) {
          await cdp.evalAsync(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
          qPlaying = await readBotBoneQuats();
          if (sumDiff(qAt35, qPlaying) > 1e-4) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.ok(sumDiff(qAt35, qPlaying) > 1e-4, `Walk animation did not advance over real frames while playing (delta=${sumDiff(qAt35, qPlaying)})`);

        assert.equal(parseToolJson(await callTool('studio_animation_control', { action: 'stop', agent_id: botId }), 'anim.stop').ok, true);
        const qStopped0 = await readBotBoneQuats();
        await cdp.evalAsync(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))`);
        await new Promise((r) => setTimeout(r, 120));
        const qStopped1 = await readBotBoneQuats();
        assert.equal(sumDiff(qStopped0, qStopped1), 0, `Animation kept advancing after studio_animation_control(stop) (delta=${sumDiff(qStopped0, qStopped1)})`);

        assert.equal(parseToolJson(await callTool('studio_timeline_control', { action: 'status' }), 'timeline.status').ok, true);
        assert.equal(parseToolJson(await callTool('studio_timeline_control', { action: 'insert_keyframe', agent_id: state.boxId, options: { frame: 10, channel: 'position.y', value: 2.5 } }), 'timeline.insert_keyframe').ok, true);
        const curve = parseToolJson(await callTool('studio_timeline_control', { action: 'get_curve', agent_id: state.boxId, options: { channel: 'position.y' } }), 'timeline.get_curve');
        assert.equal(curve.ok, true);
        assert.ok((curve.data?.pointCount ?? curve.data?.points?.length ?? 0) >= 1);
      },
    },
    {
      tools: ['studio_physics_control'],
      async run(callTool) {
        const fl = parseToolJson(await callTool('studio_agent_call', { method: 'object.create', args: [{ type: 'cube', name: physFloorName, position: [20, 0, 0], dimensions: { width: 6, height: 0.4, depth: 6 } }] }), 'object.create(PhysFloor)');
        const dy = parseToolJson(await callTool('studio_agent_call', { method: 'object.create', args: [{ type: 'cube', name: physBodyName, position: [20, 5, 0], dimensions: { size: 1 } }] }), 'object.create(PhysBall)');
        assert.equal(fl.ok, true);
        assert.equal(dy.ok, true);

        assert.equal(parseToolJson(await callTool('studio_physics_control', { action: 'status' }), 'physics.status').ok, true);
        assert.equal(parseToolJson(await callTool('studio_physics_control', { action: 'configure', config: { gravity: [0, -9.81, 0] } }), 'physics.configure').ok, true);
        assert.equal(parseToolJson(await callTool('studio_physics_control', { action: 'set_body', agent_id: fl.data.agentId, options: { body: 'fixed', collider: 'box' } }), 'physics.set_body(fixed)').ok, true);
        assert.equal(parseToolJson(await callTool('studio_physics_control', { action: 'set_body', agent_id: dy.data.agentId, options: { body: 'dynamic', collider: 'box', mass: 1 } }), 'physics.set_body(dynamic)').ok, true);
        assert.equal(parseToolJson(await callTool('studio_physics_control', { action: 'step', frames: 15, bake: false }), 'physics.step').ok, true);
        const newY = await cdp.evalAsync(`window.sceneManager.findObjectByName(${JSON.stringify(physBodyName)})?.position?.y`);
        assert.ok(typeof newY === 'number' && newY < 4.95, `Physics dynamic body did not fall (y=${newY})`);

        assert.equal(parseToolJson(await callTool('studio_physics_control', { action: 'create_joint', options: { ownerId: dy.data.agentId, targetId: fl.data.agentId, type: 'revolute', axis: 'z' } }), 'physics.create_joint').ok, true);
        const joints = parseToolJson(await callTool('studio_physics_control', { action: 'list_joints' }), 'physics.list_joints');
        assert.ok((joints.data?.joints?.length || joints.data?.length || 0) >= 1);
      },
    },
    {
      tools: ['studio_export_model'],
      async run(callTool) {
        const bad = await callTool('studio_export_model', { format: 'glb', compression: 'draco' });
        assert.equal(bad.result?.isError, true, 'Invalid draco compression must fail');
        assert.equal(parseToolJson(bad, 'export_model(draco)').error?.code, 'E_INVALID_ARG');

        let glbBuf;
        if (transport === 'python') {
          const relOut = path.join(tmpDirRel || '.', `export_${prefix}.glb`);
          const absOut = path.join(ROOT, relOut);
          const resp = await callTool('studio_export_model', { format: 'glb', compression: 'meshopt', save_path: relOut });
          assert.notEqual(resp.result?.isError, true, extractText(resp));
          glbBuf = fs.readFileSync(absOut);
        } else {
          const resp = await callTool('studio_export_model', { format: 'glb', compression: 'meshopt' });
          assert.notEqual(resp.result?.isError, true, extractText(resp));
          const out = parseToolJson(resp, 'export_model(edge)');
          assert.equal(out.format, 'glb');
          glbBuf = Buffer.from(out.content, 'base64');
        }
        assert.ok(glbBuf.includes('EXT_meshopt_compression'), `${transport} GLB missing EXT_meshopt_compression`);
        // Real Chromium GLTFLoader + MeshoptDecoder geometry/triangle verification (rejects missing BIN chunk!)
        const parsed = await parseAndVerifyGlbInChrome(cdp, glbBuf, { minMeshes: 2, minTriangles: 100, expectedMeshName: state.boxName });
        assert.ok(parsed.totalTriangles >= 100, `${transport} parsed GLB triangle count too low (${parsed.totalTriangles})`);
      },
    },
    {
      tools: ['studio_cloud_control'],
      async run(callTool) {
        const st = parseToolJson(await callTool('studio_cloud_control', { action: 'status' }), 'cloud.status');
        assert.equal(st.ok, true);
        assert.equal(typeof st.data?.enabled, 'boolean');
        const badBool = await callTool('studio_cloud_control', { action: 'upload_asset', name: 'BadPublic', options: { public: 'true' } });
        if (transport === 'edge') {
          assert.equal(badBool.result?.isError, true, 'Edge non-boolean public flag must set isError=true');
        }
        const badBoolBody = parseToolJson(badBool, 'cloud.upload_asset(badBool)');
        assert.equal(badBoolBody.ok, false);
        assert.equal(badBoolBody.error?.code, 'E_INVALID_ARG');
      },
    },
    {
      tools: ['studio_embed_share'],
      async run(callTool) {
        const okUrl = parseToolJson(await callTool('studio_embed_share', { action: 'validate_url', model_url: '/models/Bot_CC0.glb' }), 'embed.validate_url');
        assert.equal(okUrl.ok, true);
        assert.equal(okUrl.data?.valid, true);
        const badUser = parseToolJson(await callTool('studio_embed_share', { action: 'validate_url', model_url: 'https://u:p@example.com/m.glb' }), 'embed.badUser');
        assert.equal(badUser.ok === false || badUser.data?.valid === false, true);
        const badPriv = parseToolJson(await callTool('studio_embed_share', { action: 'validate_url', model_url: '/api/cloud/assets/a1/download' }), 'embed.badPriv');
        assert.equal(badPriv.ok === false || badPriv.data?.valid === false, true);
      },
    },
  ];
}

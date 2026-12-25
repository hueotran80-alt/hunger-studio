import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { SceneManager } from '../js/core/scene-manager.js';
import { UnifiedHistoryBus, inferCommandDomain, computeCommandBytes } from '../js/core/history-bus.js';
import { STUDIO_VERSION, STUDIO_RELEASE_TAG, TELEMETRY_RELEASE, STUDIO_CANONICAL_ORIGIN } from '../js/core/version.js';
import { packSceneForRust, MAT_STRIDE } from '../js/render/scene-abi-adapter.js';
import { TONEMAP, encodeTonemapMode, renderRust } from '../js/render/rust-render-bridge.js';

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

await test('UnifiedHistoryBus domain inference and command stamping', () => {
  assert.equal(inferCommandDomain({ description: 'Sculpt Stroke: Draw' }), 'sculpt');
  assert.equal(inferCommandDomain({ description: 'Vertex Paint Stroke', isPaint: true }), 'paint');
  assert.equal(inferCommandDomain({ description: 'Extrude Faces' }), 'edit');
  assert.equal(inferCommandDomain({ description: 'Insert Keyframe @ 24' }), 'timeline');
  assert.equal(inferCommandDomain({ description: 'Toggle RigidBody Physics' }), 'physics');
  assert.equal(inferCommandDomain({ description: 'Inspector: Roughness' }), 'material');
  assert.equal(inferCommandDomain({ description: 'Transform Box01' }), 'object');
  assert.equal(inferCommandDomain({ description: 'Anything' }, 'timeline'), 'timeline');
});

await test('UnifiedHistoryBus coalescing, non-linear jumpTo, eviction dispose, and clearHistory', () => {
  const scene = new THREE.Scene();
  const sm = new SceneManager(scene);
  sm.maxHistoryBytes = 4096;
  const bus = new UnifiedHistoryBus(sm, { maxBytes: 4096 });

  const state = { val: 0 };
  const disposed = [];

  const mkCmd = (label, nextVal, byteSize = 128, extra = {}) => ({
    description: label,
    object: state,
    oldState: { val: state.val },
    newState: { val: nextVal },
    dataSize() { return byteSize; },
    execute() { state.val = this.newState.val; },
    undo() { state.val = this.oldState.val; },
    dispose() { disposed.push(label); },
    ...extra,
  });

  const applyAndExec = (label, nextVal, byteSize = 128, meta = {}) => {
    const cmd = mkCmd(label, nextVal, byteSize);
    state.val = nextVal;
    return bus.execute(cmd, meta);
  };

  // Coalesce rapid updates under one key
  applyAndExec('Move Slider A', 10, 128, { domain: 'material', coalesceKey: 'slider-a', windowMs: 500 });
  applyAndExec('Move Slider A', 25, 128, { domain: 'material', coalesceKey: 'slider-a', windowMs: 500 });
  assert.equal(sm.undoStack.length, 1);
  assert.equal(state.val, 25);

  // Two distinct steps
  applyAndExec('Step B', 50, 128, { domain: 'object' });
  applyAndExec('Step C', 75, 128, { domain: 'edit' });
  assert.equal(sm.undoStack.length, 3);
  assert.equal(state.val, 75);

  // Jump back to step 1 and forward to step 2
  const j1 = bus.jumpTo(1);
  assert.equal(j1.undoCount, 1);
  assert.equal(j1.redoCount, 2);
  assert.equal(state.val, 25);

  const j2 = bus.jumpTo(2);
  assert.equal(j2.undoCount, 2);
  assert.equal(j2.redoCount, 1);
  assert.equal(state.val, 50);

  // Memory eviction (> maxBytes 4096) triggers dispose on evicted commands
  applyAndExec('Huge Geometry Op', 99, 5000, { domain: 'edit' });
  assert.ok(disposed.length >= 1, 'Expected evicted/dropped commands to call dispose()');

  const stats = bus.getMemoryStats();
  assert.ok(stats.usedBytes >= 0);
  assert.equal(stats.maxBytes, 4096);

  bus.clearHistory();
  assert.equal(sm.undoStack.length, 0);
  assert.equal(sm.redoStack.length, 0);

  // Getter-only bytes property (e.g. ModifierStackCommand) must not throw when stamped
  class ReadOnlyBytesCmd {
    constructor() { this.description = 'Modifier Stack Update'; }
    get bytes() { return 2048; }
    execute() {}
    undo() {}
  }
  sm.executeCommand(new ReadOnlyBytesCmd());
  assert.equal(sm.undoStack.length, 1);
  assert.equal(sm.undoStack[0].bytes, 2048);

  bus.dispose();
});

await test('PaintMode and GraphEditor have zero raw .undoStack.push() calls', () => {
  for (const rel of ['js/core/paint-mode.js', 'js/ui/graph-editor.js']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/\.undoStack\.push\s*\(/.test(src), false, `${rel} must not bypass executeCommand/recordExecutedCommand`);
  }
});

await test('History panel, inspector Thin-Walled Glass, and False Color controls are wired in UI', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('id="btn-edit-history"'));
  assert.ok(html.includes('id="btn-shading-false-color"'));

  const appSrc = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
  assert.ok(appSrc.includes('UnifiedHistoryBus'));
  assert.ok(appSrc.includes('cmd.undoHistory'));
  assert.ok(appSrc.includes('openHistoryPanel'));

  const inspDir = path.join(ROOT, 'js/ui/inspector');
  const inspSrc = [
    fs.readFileSync(path.join(ROOT, 'js/ui/inspector.js'), 'utf8'),
    ...fs.readdirSync(inspDir).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(inspDir, f), 'utf8')),
  ].join('\n');
  assert.ok(inspSrc.includes('id="mat-thin-walled"'));
  assert.ok(inspSrc.includes('thinWalled'));

  const fbSrc = fs.readFileSync(path.join(ROOT, 'js/ui/feedback-dialog.js'), 'utf8');
  assert.ok(fbSrc.includes('TELEMETRY_RELEASE'));
  assert.equal(fbSrc.includes('hunger-motion@0.9.0-beta.2'), false);
});

await test('Version SSOT script passes and constants match canonical domain', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/check_version_sync.mjs')], { encoding: 'utf8' });
  assert.ok(out.includes('[check_version_sync] OK:'));
  assert.equal(STUDIO_RELEASE_TAG, `v${STUDIO_VERSION}`);
  assert.equal(TELEMETRY_RELEASE, `hunger-motion@${STUDIO_VERSION}`);
  assert.equal(STUDIO_CANONICAL_ORIGIN, 'https://hunger.id.vn');
});

await test('TONEMAP.false_color === 4 and wf-shade-restir.wgsl preserves 1024u + storage buffer limits', () => {
  assert.equal(TONEMAP.false_color, 4);
  assert.equal(encodeTonemapMode('false_color') & 0xFF, 4);

  const wgsl = fs.readFileSync(path.join(ROOT, 'js/render/wf-shade-restir.wgsl'), 'utf8');
  const alphaSkipBlock = wgsl.slice(wgsl.indexOf('if (alphaSkip)'), wgsl.indexOf('if (alphaSkip)') + 450);
  assert.ok(alphaSkipBlock.includes('1024u'), 'alphaSkip must preserve bit 1024u (kFlagVolPrimaryAov)');

  const parts = wgsl.split(/^\/\/ === SECTION: (.+) ===$/gm);
  assert.ok(parts.length >= 3, 'Expected SECTION markers in wf-shade-restir.wgsl');
  for (let i = 1; i < parts.length; i += 2) {
    const sectionName = parts[i].trim();
    const sectionBody = parts[i + 1] || '';
    const bindings = [...sectionBody.matchAll(/@group\((\d+)\)\s+@binding\(\d+\)\s+var<storage/g)];
    const perGroup = new Map();
    for (const m of bindings) {
      const g = Number(m[1]);
      perGroup.set(g, (perGroup.get(g) || 0) + 1);
    }
    for (const [g, count] of perGroup.entries()) {
      assert.ok(count <= 8, `Section ${sectionName} group ${g} uses ${count} storage buffers (>8 limit)`);
    }
  }
});

await test('Thin-Walled Glass ABI slot 39 & Rust WASM False Color / Thin-Wall / CpuTlas render', async () => {
  const mkTestScene = (thinWalled) => {
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0.05, 0.06, 0.08);
    const back = new THREE.Mesh(
      new THREE.PlaneGeometry(6, 4),
      new THREE.MeshStandardMaterial({ color: 0xe64545, roughness: 0.85 })
    );
    back.position.set(0, 1.5, -2);
    const pane = new THREE.Mesh(
      new THREE.BoxGeometry(1.6, 1.6, 0.25),
      new THREE.MeshPhysicalMaterial({ color: 0xffffff, transmission: 0.98, roughness: 0.02, ior: 1.5, thickness: 0.5 })
    );
    pane.material.userData.thinWalled = thinWalled;
    pane.position.set(0, 1.4, 0.2);
    pane.rotation.y = 0.55;

    // Instanced mesh with mirrored negative-det instance + regular instance to exercise CpuTlas
    const instGeo = new THREE.BoxGeometry(0.4, 0.4, 0.4);
    const instMat = new THREE.MeshStandardMaterial({ color: 0x3b82f6, roughness: 0.4, metalness: 0.2 });
    const inst = new THREE.InstancedMesh(instGeo, instMat, 2);
    const m0 = new THREE.Matrix4().makeTranslation(-1.5, 0.4, -0.5);
    const m1 = new THREE.Matrix4().makeTranslation(1.5, 0.4, -0.5).scale(new THREE.Vector3(-1, 1, 1));
    inst.setMatrixAt(0, m0);
    inst.setMatrixAt(1, m1);
    inst.instanceMatrix.needsUpdate = true;

    const key = new THREE.DirectionalLight(0xfff4e0, 4.5);
    key.position.set(3, 5, 4);
    scene.add(back, pane, inst, key, new THREE.AmbientLight(0xffffff, 0.5));
    const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 40);
    cam.position.set(0, 1.5, 3.6);
    cam.lookAt(0, 1.4, 0);
    return { scene, camera: cam };
  };

  const solid = mkTestScene(false);
  const thin = mkTestScene(true);

  const packedSolid = packSceneForRust({ ...solid, width: 64, height: 64, supportTlas: true });
  const packedThin = packSceneForRust({ ...thin, width: 64, height: 64, supportTlas: true });
  assert.ok(packedSolid.mats.length >= MAT_STRIDE);
  let foundSolidThick = false;
  let foundThinSlot = false;
  for (let i = 0; i < packedSolid.mats.length; i += MAT_STRIDE) {
    if (Math.abs(packedSolid.mats[i + 39] - 0.5) < 1e-4) foundSolidThick = true;
  }
  for (let i = 0; i < packedThin.mats.length; i += MAT_STRIDE) {
    if (packedThin.mats[i + 39] < -0.5) foundThinSlot = true;
  }
  assert.ok(foundSolidThick, 'Solid glass should encode positive thickness in slot 39');
  assert.ok(foundThinSlot, 'Thin-walled glass should encode -1 in slot 39');

  const resSolid = await renderRust(packedSolid, { width: 64, height: 64, samples: 8, denoise: false, tonemap: 'agx', threads: 1 });
  const resThin = await renderRust(packedThin, { width: 64, height: 64, samples: 8, denoise: false, tonemap: 'agx', threads: 1 });
  const resFc = await renderRust(packedSolid, { width: 64, height: 64, samples: 8, denoise: false, tonemap: 'false_color', threads: 1 });

  let diffThinVsSolid = 0;
  let diffFcVsAgx = 0;
  for (let i = 0; i < resSolid.rgba.length; i += 4) {
    if (Math.abs(resSolid.rgba[i] - resThin.rgba[i]) > 6) diffThinVsSolid++;
    if (Math.abs(resSolid.rgba[i] - resFc.rgba[i]) + Math.abs(resSolid.rgba[i + 1] - resFc.rgba[i + 1]) > 15) diffFcVsAgx++;
  }
  assert.ok(diffThinVsSolid > 25, `Expected thin-walled vs solid glass difference (${diffThinVsSolid} px)`);
  assert.ok(diffFcVsAgx > 100, `Expected False Color vs AgX heatmap difference (${diffFcVsAgx} px)`);
});

console.log(`Passed ${passed} Wave B checks.`);

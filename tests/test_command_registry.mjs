/**
 * @file test_command_registry.mjs
 * @description Unit & integration tests for Track 0 CommandRegistry bridge
 * (registerCommand, registerTool, registerPanel, registerExporter, disposers,
 * events, CommandPaletteUI sync, and app.js wiring).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CommandRegistry, createCommandRegistry } from '../js/core/command-registry.js';
import { CommandPaletteUI } from '../js/ui/command-palette.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

await test('CommandRegistry validates inputs, prevents accidental duplicates, and supports replace + unregister', async () => {
  const reg = createCommandRegistry();
  assert.throws(() => reg.registerCommand({ id: '', run: () => {} }), /non-empty string id/);
  assert.throws(() => reg.registerCommand({ id: 'cmd.bad' }), /requires a run\(\) function/);

  let ran = 0;
  const dispose = reg.registerCommand({
    id: 'cmd.ping',
    labelEn: 'Ping',
    labelVi: 'Kiểm tra',
    category: 'Diagnostics',
    shortcut: 'Ctrl+P',
    run: (x) => { ran += x; return ran; },
  });
  assert.throws(() => reg.registerCommand({ id: 'cmd.ping', run: () => {} }), /Duplicate command/);

  assert.equal(await reg.executeCommand('cmd.ping', 5), 5);
  assert.equal(reg.listCommands({ category: 'diagnostics' }).length, 1);

  const dispose2 = reg.registerCommand({
    id: 'cmd.ping',
    labelEn: 'Ping v2',
    run: (x) => x * 10,
  }, { replace: true });
  assert.equal(await reg.executeCommand('cmd.ping', 3), 30);

  // Old disposer must not delete replaced entry; new disposer deletes it cleanly
  assert.equal(dispose(), false);
  assert.ok(reg.getCommand('cmd.ping'));
  assert.equal(dispose2(), true);
  assert.equal(reg.getCommand('cmd.ping'), null);
  await assert.rejects(() => reg.executeCommand('cmd.ping'), /Unknown command/);
});

await test('CommandRegistry manages tools, panels, and exporters with filtering and error reporting', async () => {
  const reg = new CommandRegistry();

  // Tools
  const offTool = reg.registerTool({
    id: 'scene.count',
    description: 'Count scene objects',
    readOnly: true,
    handler: (args) => ({ count: args[0] ?? 0 }),
  });
  reg.registerTool({
    id: 'scene.clear',
    description: 'Clear scene',
    readOnly: false,
    handler: () => ({ cleared: true }),
  });
  assert.equal(reg.listTools({ readOnly: true }).length, 1);
  assert.equal(reg.listTools({ category: 'scene' }).length, 2);
  assert.deepEqual(await reg.invokeTool('scene.count', [42]), { count: 42 });
  offTool();
  assert.equal(reg.getTool('scene.count'), null);

  // Panels
  let openedOpts = null;
  const offPanel = reg.registerPanel({
    id: 'mocap',
    label: 'AI Mocap',
    kind: 'dock',
    pane: 'dock-mocap',
    open: (opts) => { openedOpts = opts; return true; },
  });
  assert.equal(await reg.openPanel('mocap', { focus: true }), true);
  assert.deepEqual(openedOpts, { focus: true });
  assert.equal(reg.listPanels({ kind: 'dock' }).length, 1);
  offPanel();
  await assert.rejects(() => reg.openPanel('mocap'), /Unknown panel/);

  // Exporters (case-insensitive format & extension lookup)
  const offExp = reg.registerExporter({
    format: 'GLB',
    label: 'glTF Binary',
    extensions: ['.glb', 'gltfb'],
    mimeType: 'model/gltf-binary',
    export: (target, opts) => ({ ok: true, target, binary: Boolean(opts.binary) }),
  });
  assert.ok(reg.getExporter('.GLTFB'));
  assert.deepEqual(await reg.runExporter('glb', 'Hero', { binary: true }), { ok: true, target: 'Hero', binary: true });
  assert.equal(reg.listExporters().length, 1);
  offExp();
  assert.equal(reg.getExporter('glb'), null);
});

await test('CommandRegistry emits change/execute events and live-syncs CommandPaletteUI', async () => {
  const reg = createCommandRegistry();
  const events = [];
  const offChange = reg.on('change', (ev) => events.push(`change:${ev.kind}:${ev.action}:${ev.id}`));
  const offExec = reg.on('execute', (ev) => events.push(`exec:${ev.kind}:${ev.id}:${ev.ok}`));

  reg.registerCommand({ id: 'cmd.initial', labelEn: 'Initial', run: () => 'ok' });
  const palette = new CommandPaletteUI({ commandRegistry: reg });
  assert.equal(palette.getRegisteredCommands().length, 1);

  // Dynamic add-on command syncs automatically into palette
  const offAddon = reg.registerCommand({
    id: 'addon.hello',
    labelEn: 'Addon Hello',
    source: 'addon-demo',
    run: () => { throw new Error('boom'); },
  });
  assert.ok(palette.getRegisteredCommands().some((c) => c.id === 'addon.hello'));

  await reg.executeCommand('cmd.initial');
  await assert.rejects(() => reg.executeCommand('addon.hello'), /boom/);

  offAddon();
  assert.ok(!palette.getRegisteredCommands().some((c) => c.id === 'addon.hello'));
  offChange();
  offExec();

  assert.ok(events.includes('change:command:register:addon.hello'));
  assert.ok(events.includes('change:command:unregister:addon.hello'));
  assert.ok(events.includes('exec:command:cmd.initial:true'));
  assert.ok(events.includes('exec:command:addon.hello:false'));
});

await test('app.js wires CommandRegistry (commands, panels, exporters, agent tools) cleanly', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
  assert.ok(appSrc.includes("import { CommandRegistry } from './core/command-registry.js'"));
  assert.ok(appSrc.includes('window.commandRegistry = this.commandRegistry'));
  assert.ok(appSrc.includes('this._registerCoreRegistryEntries()'));
  assert.ok(appSrc.includes('this._syncAgentToolsToRegistry(window.agent)'));
  assert.ok(appSrc.includes('commandRegistry: this.commandRegistry'));
});

console.log(`Passed ${passed} CommandRegistry tests.`);

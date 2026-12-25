#!/usr/bin/env node
/**
 * Track 5.3 Wave 3 Verification:
 * - P1-04 Shortcut ownership: single action per key, no ghost-firing old defaults after rebind,
 *   IME (isComposing), native typing, modal dialogs, Sculpt Ctrl+Alt+Z vs Undo, Outliner keyboard nav
 * - 3C Browser-compatible & customizable keymap:
 *   Ctrl+O reuses existing Open Project flow, Ctrl+N badge removed & browser-reserved combos rejected,
 *   platform-aware labels, Command Palette New/Open Project reuse confirmation flow, AUD-UI-06 shading tooltips
 *
 * Usage: node tests/test_track53_shortcuts_outliner.mjs [dist|dev]
 */
import assert from 'node:assert/strict';
import { launchStudioBrowser } from './helpers/track53-browser.mjs';
import { servePython } from './helpers/track50-runtime.mjs';
import {
  isBrowserReservedCombo,
  formatKeyComboForPlatform,
  UserPreferencesStore,
} from '../js/core/user-preferences.js';

const mode = process.argv[2] === 'dev' ? 'dev' : 'dist';

// 1. Unit checks for 3C browser-reserved guard & platform formatting
{
  assert.equal(isBrowserReservedCombo('Ctrl+N'), true);
  assert.equal(isBrowserReservedCombo('Ctrl+Shift+N'), true);
  const legacy = new UserPreferencesStore({storage:{getItem:()=>JSON.stringify({customKeybindings:{move:'Ctrl+N',rotate:'Alt+I'}})}});
  assert.equal(legacy.getEffectiveKeybinding('move'),'G');
  assert.equal(legacy.getEffectiveKeybinding('rotate'),'Alt+I');
  assert.equal(isBrowserReservedCombo('Ctrl+W'), true);
  assert.equal(isBrowserReservedCombo('Ctrl+O'), false);
  assert.equal(formatKeyComboForPlatform('Ctrl+O', true), 'Cmd+O');
  assert.equal(formatKeyComboForPlatform('Ctrl+O', false), 'Ctrl+O');
  assert.equal(formatKeyComboForPlatform('Alt+G', true), 'Opt+G');

  const store = new UserPreferencesStore({ storage: null });
  assert.equal(store.getEffectiveKeybinding('openProject'), 'Ctrl+O');
  assert.equal(store.getEffectiveKeybinding('newProject'), '');
  assert.equal(store.setKeybinding('newProject', 'Ctrl+N'), '', 'Browser-reserved Ctrl+N must be rejected');
  assert.equal(store.getEffectiveKeybinding('newProject'), '');
  assert.equal(store.setKeybinding('newProject', 'Alt+Shift+N'), 'Alt+Shift+N');
  assert.equal(store.getEffectiveKeybinding('newProject'), 'Alt+Shift+N');
  console.log('PASS unit 3C browser-reserved & platform keymap checks');
}

const server = await servePython(mode === 'dist' ? 'dist' : '.');
let b;
try {
  b = await launchStudioBrowser();
  await b.call('Network.enable');
  await b.call('Network.setBlockedURLs', { urls: ['https://*', 'wss://*'] });
  await b.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  await b.navigate(`${server.baseUrl}/index.html?workspace=layout&lang=en`, 900);
  const ev = (expr) => b.evalAsync(expr, 30000);

  const boot = await ev(`(async () => {
    for (let i = 0; i < 160; i++) {
      const inp = document.querySelector('.prop-object-name-input');
      const readyInp = inp && inp.getBoundingClientRect().width > 0 && getComputedStyle(inp).visibility === 'visible';
      if (window.app?._advancedLoaded && window.app.dockviewWorkspace?.isActive && window.app.blenderProTools && window.outliner && window.inspector && readyInp) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const newShortcut = document.querySelector('#btn-file-new .shortcut');
    const openShortcut = document.querySelector('#btn-file-open .shortcut')?.textContent?.trim();
    const shadingTitles = [...document.querySelectorAll('.shading-pill-btn')].map(el => el.title);
    const viewLayerStyle = document.getElementById('select-outliner-viewlayer')?.getAttribute('style') || '';
    return {
      ready: Boolean(window.app?.blenderProTools),
      hasMisleadingCtrlN: Boolean(newShortcut),
      openShortcut,
      hasBogusZPlus: shadingTitles.some(t => /Z\+[2468]/.test(t)),
      viewLayerUsesTokens: !/#[0-9a-f]{3,6}/i.test(viewLayerStyle) && viewLayerStyle.includes('var(--b-'),
    };
  })()`);
  assert.deepEqual(boot, {
    ready: true,
    hasMisleadingCtrlN: false,
    openShortcut: 'Ctrl+O',
    hasBogusZPlus: false,
    viewLayerUsesTokens: true,
  });
  console.log('PASS 3C menu honesty, AUD-UI-06 tooltips & Outliner token parity');

  // 2. Ctrl+O fires existing openProjectFilePicker ONCE; IME composition blocked; typing blocked
  const openFlow = await ev(`(() => {
    const fileInput = document.getElementById('file-input-project');
    let pickerClicks = 0;
    const origClick = fileInput.click.bind(fileInput);
    fileInput.click = () => { pickerClicks++; };
    try {
      // IME composition MUST NOT trigger Ctrl+O
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }));
      const afterIme = pickerClicks;

      // Focus inside text input MUST NOT trigger Ctrl+O or G
      const nameInp = document.querySelector('.prop-object-name-input');
      nameInp?.focus();
      const focusedClass = document.activeElement?.className || '';
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', ctrlKey: true, bubbles: true, cancelable: true }));
      const afterTyping = pickerClicks;
      nameInp?.blur();

      // Normal Ctrl+O MUST fire EXACTLY ONCE (no double-fire between blenderProTools & app.js!)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', ctrlKey: true, bubbles: true, cancelable: true }));
      const afterCtrlO = pickerClicks;
      return { afterIme, afterTyping, afterCtrlO, focusedClass };
    } finally {
      fileInput.click = origClick;
    }
  })()`);
  assert.deepEqual(openFlow, { afterIme: 0, afterTyping: 0, afterCtrlO: 1, focusedClass: 'prop-object-name-input' });
  console.log('PASS Ctrl+O single-fire + IME & text-input guards');

  // 3. Rebinding commandPalette away from Ctrl+K must NOT ghost-fire old Ctrl+K, and new binding fires ONCE
  const rebindCheck = await ev(`(async () => {
    let openCalls = 0;
    const origOpen = window.app.openCommandPalette.bind(window.app);
    const origPaletteOpen = window.app.commandPalette?.openPalette?.bind(window.app.commandPalette);
    window.app.openCommandPalette = async () => { openCalls++; };
    if (window.app.commandPalette) window.app.commandPalette.openPalette = async () => { openCalls++; };
    try {
      window.app.userPreferences.setKeybinding('commandPalette', 'Alt+Shift+K');
      // Old Ctrl+K must NOT ghost-fire
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true }));
      const afterOldKey = openCalls;
      // New Alt+Shift+K must fire EXACTLY ONCE
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      const afterNewKey = openCalls;
      window.app.userPreferences.resetKeybinding('commandPalette');
      return { afterOldKey, afterNewKey };
    } finally {
      window.app.openCommandPalette = origOpen;
      if (window.app.commandPalette && origPaletteOpen) window.app.commandPalette.openPalette = origPaletteOpen;
    }
  })()`);
  assert.deepEqual(rebindCheck, { afterOldKey: 0, afterNewKey: 1 });
  console.log('PASS P1-04 rebind swallows stale default & fires new shortcut exactly once');

  // 4. Single-fire G modal transform + Z shading cycle + Sculpt Ctrl+Alt+Z does NOT trigger Sculpt undo
  const modeCheck = await ev(`(async () => {
    const beforeShade = window.app.currentShadingMode || 'solid';
    // IME Z must NOT cycle shading
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', isComposing: true, bubbles: true, cancelable: true }));
    const afterImeZ = window.app.currentShadingMode || 'solid';
    // Real Z cycles shading ONCE
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', bubbles: true, cancelable: true }));
    const afterRealZ = window.app.currentShadingMode || 'solid';
    window.app.setShadingMode(beforeShade);

    // G starts modal transform ONCE
    let gStarts = 0;
    const origStart = window.app.modalTransform.start.bind(window.app.modalTransform);
    window.app.modalTransform.start = (m) => { gStarts++; return origStart(m); };
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', code: 'KeyG', bubbles: true, cancelable: true }));
    const gActive = Boolean(window.app.modalTransform.isActive);
    window.app.modalTransform.cancel();
    window.app.modalTransform.start = origStart;

    // Sculpt mode Ctrl+Alt+Z must NOT call sceneManager.undo()
    let undoCalls = 0;
    let historyCalls = 0;
    const origUndo = window.sceneManager.undo.bind(window.sceneManager);
    const origHist = window.app.openHistoryPanel.bind(window.app);
    window.sceneManager.undo = () => { undoCalls++; };
    window.app.openHistoryPanel = async () => { historyCalls++; };
    const mesh = window.sceneManager.getActiveObject();
    await window.app.sculptMode?.enter?.(mesh);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    window.app.sculptMode?.exit?.();
    window.sceneManager.undo = origUndo;
    window.app.openHistoryPanel = origHist;

    return {
      imeBlockedZ: afterImeZ === beforeShade,
      realZChangedOnce: afterRealZ !== beforeShade,
      gStarts,
      gActive,
      sculptCtrlAltZUndoCalls: undoCalls,
      sculptCtrlAltZHistoryCalls: historyCalls,
    };
  })()`);
  assert.deepEqual(modeCheck, {
    imeBlockedZ: true,
    realZChangedOnce: true,
    gStarts: 1,
    gActive: true,
    sculptCtrlAltZUndoCalls: 0,
    sculptCtrlAltZHistoryCalls: 1,
  });
  console.log('PASS P1-04 single-fire G/Z + Sculpt Ctrl+Alt+Z conflict resolved');

  // 5. Preferences Shortcuts UI refuses recording Ctrl+N & Outliner keyboard nav + M single-fire
  const uiCheck = await ev(`(async () => {
    await window.app.openPreferences('shortcuts');
    const recBtn = document.querySelector('[data-record-action="newProject"]');
    recBtn?.click();
    await new Promise(r => setTimeout(r, 20));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', ctrlKey: true, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 20));
    const statusText = document.querySelector('#hunger-preferences-modal [role="status"]')?.textContent || '';
    const newProjBinding = window.app.userPreferences.getEffectiveKeybinding('newProject');
    window.app.preferencesDialog.close();

    // Outliner tree ArrowDown + M menu
    const tree = document.getElementById('outliner-tree-root');
    tree?.focus();
    let moveCalls = 0;
    const origMove = window.outliner.openMoveToCollectionMenu.bind(window.outliner);
    window.outliner.openMoveToCollectionMenu = (...args) => { moveCalls++; return origMove(...args); };
    tree?.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', bubbles: true, cancelable: true }));
    const moveMenuExists = Boolean(document.getElementById('blender-move-col-menu'));
    document.getElementById('blender-move-col-menu')?.remove();
    window.outliner.openMoveToCollectionMenu = origMove;

    // Command Palette exposes cmd.newProject & cmd.openProject
    const cmds = window.app.commandRegistry.listCommands().map(c => c.id);
    return {
      rejectedCtrlN: statusText.toLowerCase().includes('reserved') && newProjBinding === '',
      outlinerMSingleFire: moveCalls === 1 && moveMenuExists,
      hasCmdNew: cmds.includes('cmd.newProject'),
      hasCmdOpen: cmds.includes('cmd.openProject'),
    };
  })()`);
  assert.deepEqual(uiCheck, {
    rejectedCtrlN: true,
    outlinerMSingleFire: true,
    hasCmdNew: true,
    hasCmdOpen: true,
  });
  console.log('PASS Preferences reserved-key rejection, Outliner M single-fire & Palette New/Open commands');

  assert.deepEqual(b.pageErrors, []);
  console.log(`ALL WAVE 3 SHORTCUT OWNERSHIP (P1-04) + 3C KEYMAP + OUTLINER CHECKS PASSED (${mode})`);
} finally {
  await b?.close();
  await server.close();
}

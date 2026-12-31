#!/usr/bin/env node
/**
 * Track 5.3 Wave 2 Verification:
 * - Cold-boot decoded JS <= Track 5.2 baseline (6,376,225 B) with 0 lazy tabs / 0 React at boot
 * - Progressive React 2C Data Diagnostics island mount, Radix tabs, live toggle, and clean unmount
 * - P1-03 Agent/MCP real readiness contract under:
 *   1. Slow module load (450ms > legacy 80ms)
 *   2. Selection change mid-load (rejects E_SELECTION_CHANGED)
 *   3. Tab switch mid-load (rejects E_TAB_SUPERSEDED, no stale DOM overwrite)
 *   4. Panel closed/hidden mid-load (rejects E_PANEL_CLOSED)
 *   5. Network/module load failure + Retry recovery (rejects E_LOAD_FAILED, never caches failure, retry succeeds)
 *   6. Real Agent material/modifier edits + Undo/Redo transaction safety
 *
 * Usage: node tests/test_track53_inspector_agent.mjs [dist|dev]
 */
import assert from 'node:assert/strict';
import { launchStudioBrowser } from './helpers/track53-browser.mjs';
import { servePython } from './helpers/track50-runtime.mjs';

const mode = process.argv[2] === 'dev' ? 'dev' : 'dist';
const BASELINE_52_JS_BYTES = 6376225;

const server = await servePython(mode === 'dist' ? 'dist' : '.');
let b;
try {
  b = await launchStudioBrowser();
  await b.call('Network.enable');
  // Unbundled dev modules exceed Chromium's default resource timing buffer.
  await b.call('Page.addScriptToEvaluateOnNewDocument', { source: 'performance.setResourceTimingBufferSize(2000)' });
  await b.call('Network.setBlockedURLs', { urls: ['https://*', 'wss://*'] });
  await b.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  await b.navigate(`${server.baseUrl}/index.html?workspace=layout&lang=en`, 900);
  const ev = (expr) => b.evalAsync(expr, 30000);

  // Wait for Layout + Inspector + Agent
  const booted = await ev(`(async () => {
    for (let i = 0; i < 160; i++) {
      if (window.app?._advancedLoaded && window.inspector && window.sceneManager && window.agent?.ui) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const res = performance.getEntriesByType('resource').filter(r => r.name.includes('.js'));
    const jsBytes = res.reduce((s, r) => s + (r.decodedBodySize || 0), 0);
    const urls = res.map(r => r.name);
    return {
      ready: Boolean(window.inspector && window.agent?.ui),
      jsBytes,
      hasMaterialTabAtBoot: urls.some(u => u.includes('material-tab')),
      hasModifierTabAtBoot: urls.some(u => u.includes('modifier-tab')),
      hasArmatureTabAtBoot: urls.some(u => u.includes('armature-tab')),
      hasDataTabAtBoot: urls.some(u => u.includes('data-tab')),
      hasShellReactAtBoot: urls.some(u => /\\/shell[-.]/i.test(u) && !u.includes('loader') && !u.includes('focus')),
      transformRows: document.querySelector('#inspector-panel .prop-card')?.querySelectorAll('.prop-row').length || 0,
      hasQuickRoughness: Boolean(document.getElementById('mat-roughness')),
    };
  })()`);

  assert.equal(booted.ready, true, 'Inspector & Agent must boot');
  assert.equal(booted.hasMaterialTabAtBoot, false, 'material-tab must NOT load at cold boot');
  assert.equal(booted.hasModifierTabAtBoot, false, 'modifier-tab must NOT load at cold boot');
  assert.equal(booted.hasArmatureTabAtBoot, false, 'armature-tab must NOT load at cold boot');
  assert.equal(booted.hasDataTabAtBoot, false, 'data-tab must NOT load at cold boot');
  assert.equal(booted.hasShellReactAtBoot, false, 'React shell must NOT load at cold boot');
  assert.equal(booted.transformRows, 4, 'Object tab Transform card must keep 4 rows');
  assert.equal(booted.hasQuickRoughness, true, 'Object tab must expose Quick PBR Roughness');
  if (mode === 'dist') {
    assert.ok(
      booted.jsBytes <= BASELINE_52_JS_BYTES,
      `Layout cold-boot JS (${booted.jsBytes}) must be <= Track 5.2 baseline (${BASELINE_52_JS_BYTES})`
    );
  }
  console.log('PASS Wave 2 cold-boot isolation + budget', { mode, jsBytes: booted.jsBytes, deltaVs52: booted.jsBytes - BASELINE_52_JS_BYTES });

  // Concurrent first callers share the module, never their cancellation scope.
  const firstUV = await ev(`(async () => {
    const mesh = window.inspector.targetObject;
    const original = mesh.geometry;
    const uv = original.getAttribute('uv');
    const before = Array.from(uv.array);
    const { agentId } = (await window.agent.scene.find()).data.find(o => o.uuid === mesh.uuid);
    const loads = () => performance.getEntriesByType('resource').filter(r => r.name.includes('agent-uv-decal')).length;
    const cold = loads();
    const ac = new AbortController();
    const write = window.agent._invokeWithContext('uv.transform', [agentId, { offset: [0.25, 0] }], { signal: ac.signal });
    const read = window.agent.uv.list(agentId);
    ac.abort();
    const [cancelled, result] = await Promise.all([write, read]);
    return {
      cold, loaded: loads(), cancelled: cancelled.error?.code,
      intact: mesh.geometry === original && before.every((v, i) => uv.array[i] === v),
      correct: result.ok && result.data.meshAgentId === agentId && result.data.channels[0]?.vertices === uv.count,
    };
  })()`);
  assert.deepEqual(firstUV, { cold: 0, loaded: 1, cancelled: 'E_CANCELLED', intact: true, correct: true });
  console.log('PASS UV agent first use, independent cancellation and live mesh channel count');

  // 1. Progressive React 2C Data Diagnostics Island mount, interaction & clean unmount
  const reactCheck = await ev(`(async () => {
    const res = await window.agent.ui.openPanel('inspector.data');
    // Agent readiness must include the island commit on the first cold open.
    const mounted = Boolean(document.querySelector('.inspector-react-root [data-react-mounted="true"]'));
    const tabs = [...document.querySelectorAll('.insp-react-tab')];
    const flagsTab = tabs[2];
    flagsTab?.click();
    await new Promise(r => setTimeout(r, 20));
    const mesh = window.inspector.targetObject;
    const beforeCast = Boolean(mesh.castShadow);
    const toggleBtn = document.querySelector('.insp-react-pane[data-state="active"] .insp-react-btn');
    toggleBtn?.click();
    await new Promise(r => setTimeout(r, 20));
    const afterCast = Boolean(mesh.castShadow);
    // Restore original castShadow
    toggleBtn?.click();
    const unmountsBeforeSwitch = window.inspector._reactIslandUnmounts.length;

    // Switch back to object tab -> React island MUST unmount cleanly
    await window.agent.ui.openPanel('inspector.object');
    const stillInDom = Boolean(document.querySelector('.inspector-react-root'));
    const unmountsAfterSwitch = window.inspector._reactIslandUnmounts.length;
    return {
      readinessOk: Boolean(res?.ok && res?.data?.readiness?.ok),
      mounted,
      tabCount: tabs.length,
      toggledShadow: beforeCast !== afterCast,
      unmountsBeforeSwitch,
      stillInDom,
      unmountsAfterSwitch,
    };
  })()`);
  assert.deepEqual(reactCheck, {
    readinessOk: true,
    mounted: true,
    tabCount: 3,
    toggledShadow: true,
    unmountsBeforeSwitch: 1,
    stillInDom: false,
    unmountsAfterSwitch: 0,
  });
  console.log('PASS Wave 2 React 2C Data Diagnostics island mount/interact/unmount');

  // 2. P1-03 Scenario 1: Slow lazy module load (450ms > old 80ms fixed sleep) + real Agent edit + Undo/Redo
  const slowLoadRes = await ev(`(async () => {
    const insp = window.inspector;
    const origLoader = insp._tabLoaders.material;
    insp._loadedTabs.delete('material');
    insp._tabLoadPromises.delete('material');
    insp._tabLoaders.material = async () => {
      await new Promise(r => setTimeout(r, 450));
      return origLoader();
    };
    const t0 = performance.now();
    const openRes = await window.agent.ui.openPanel('inspector.material');
    const elapsed = performance.now() - t0;
    insp._tabLoaders.material = origLoader;

    // Default Cube starts as Default Clay -> click Create PBR Material to expose full PBR channels
    document.getElementById('btn-create-mat')?.click();
    const hasThinWalled = Boolean(document.getElementById('mat-thin-walled'));
    const readyAttr = document.getElementById('properties-content-body')?.dataset.inspectorTabReady;
    const mesh = insp.targetObject;
    const beforeRough = mesh.material.roughness;
    const roughEl = document.getElementById('mat-roughness');
    roughEl.value = '0.88';
    roughEl.dispatchEvent(new Event('input', { bubbles: true }));
    roughEl.dispatchEvent(new Event('change', { bubbles: true }));
    const editedRough = mesh.material.roughness;
    window.sceneManager.undo();
    const afterUndoRough = mesh.material.roughness;
    const domAfterUndo = parseFloat(document.getElementById('mat-roughness')?.value || '0');
    window.sceneManager.redo();
    const afterRedoRough = mesh.material.roughness;
    window.sceneManager.undo();
    return {
      elapsed: Math.round(elapsed),
      ok: Boolean(openRes?.ok && openRes?.data?.readiness?.ok),
      hasThinWalled,
      readyAttr,
      editedOk: Math.abs(editedRough - 0.88) < 1e-3,
      undoOk: Math.abs(afterUndoRough - beforeRough) < 1e-3 && Math.abs(domAfterUndo - beforeRough) < 1e-2,
      redoOk: Math.abs(afterRedoRough - 0.88) < 1e-3,
    };
  })()`);
  assert.ok(slowLoadRes.elapsed >= 400, `Slow load must actually wait >=400ms (got ${slowLoadRes.elapsed}ms)`);
  assert.equal(slowLoadRes.ok, true);
  assert.equal(slowLoadRes.hasThinWalled, true);
  assert.equal(slowLoadRes.readyAttr, 'true');
  assert.equal(slowLoadRes.editedOk, true);
  assert.equal(slowLoadRes.undoOk, true);
  assert.equal(slowLoadRes.redoOk, true);
  console.log('PASS P1-03 slow module load (450ms) + Agent edit + Undo/Redo', slowLoadRes);

  // 3. P1-03 Scenario 2: Selection changes mid-load -> MUST reject E_SELECTION_CHANGED
  const selChangeRes = await ev(`(async () => {
    const insp = window.inspector;
    const origLoader = insp._tabLoaders.modifier;
    const cube1 = insp.targetObject;
    const cube2 = window.studio.addCube({ name: 'SecondTargetCube', position: [3, 0, 0] });
    window.sceneManager.select(cube1);
    insp.setTargetObject(cube1);
    insp.render();

    insp._loadedTabs.delete('modifier');
    insp._tabLoadPromises.delete('modifier');
    insp._tabLoaders.modifier = async () => {
      await new Promise(r => setTimeout(r, 320));
      return origLoader();
    };
    const p = window.agent.ui.openPanel('inspector.modifier');
    setTimeout(() => window.sceneManager.select(cube2), 60);
    const out = await p;
    insp._tabLoaders.modifier = origLoader;
    window.sceneManager.removeObject(cube2);
    window.sceneManager.select(cube1);
    return { ok: Boolean(out?.ok), code: out?.error?.code, msg: out?.error?.message };
  })()`);
  assert.equal(selChangeRes.ok, false, 'Selection change mid-load must NOT return fake-green');
  assert.equal(selChangeRes.code, 'E_CONFLICT');
  assert.match(selChangeRes.msg, /E_SELECTION_CHANGED/);
  console.log('PASS P1-03 selection changed mid-load rejects E_CONFLICT [E_SELECTION_CHANGED]');

  // 4. P1-03 Scenario 3: Tab superseded mid-load -> MUST reject E_TAB_SUPERSEDED & not overwrite DOM
  const tabSwitchRes = await ev(`(async () => {
    const insp = window.inspector;
    const origLoader = insp._tabLoaders.modifier;
    insp._loadedTabs.delete('modifier');
    insp._tabLoadPromises.delete('modifier');
    insp._tabLoaders.modifier = async () => {
      await new Promise(r => setTimeout(r, 300));
      return origLoader();
    };
    const p = window.agent.ui.openPanel('inspector.modifier');
    setTimeout(() => insp.openTab('world'), 50);
    const out = await p;
    await new Promise(r => setTimeout(r, 320));
    insp._tabLoaders.modifier = origLoader;
    return {
      ok: Boolean(out?.ok),
      code: out?.error?.code,
      msg: out?.error?.message,
      finalTab: insp.activeTab,
      worldControlIntact: Boolean(document.getElementById('world-bg-color')),
      modifierLeaked: Boolean(document.getElementById('modifier-add-select')),
    };
  })()`);
  assert.equal(tabSwitchRes.ok, false, 'Superseded tab must reject');
  assert.equal(tabSwitchRes.code, 'E_CANCELLED');
  assert.match(tabSwitchRes.msg, /E_TAB_SUPERSEDED/);
  assert.equal(tabSwitchRes.finalTab, 'world');
  assert.equal(tabSwitchRes.worldControlIntact, true);
  assert.equal(tabSwitchRes.modifierLeaked, false, 'Stale async tab must not overwrite active tab DOM');
  console.log('PASS P1-03 tab superseded mid-load rejects E_CANCELLED [E_TAB_SUPERSEDED] without DOM corruption');

  // 5. P1-03 Scenario 4: Panel closed/hidden mid-load -> MUST reject E_PANEL_CLOSED
  const panelCloseRes = await ev(`(async () => {
    const insp = window.inspector;
    const origLoader = insp._tabLoaders.modifier;
    insp._loadedTabs.delete('modifier');
    insp._tabLoadPromises.delete('modifier');
    insp._tabLoaders.modifier = async () => {
      await new Promise(r => setTimeout(r, 300));
      return origLoader();
    };
    const p = window.agent.ui.openPanel('inspector.modifier');
    setTimeout(() => {
      insp.container.style.display = 'none';
      insp._notifyReadyWaiters();
    }, 60);
    const out = await p;
    insp.container.style.display = '';
    insp._tabLoaders.modifier = origLoader;
    return { ok: Boolean(out?.ok), code: out?.error?.code, msg: out?.error?.message };
  })()`);
  assert.equal(panelCloseRes.ok, false, 'Closed panel mid-load must reject');
  assert.equal(panelCloseRes.code, 'E_DISCONNECTED');
  assert.match(panelCloseRes.msg, /E_PANEL_CLOSED/);
  console.log('PASS P1-03 panel closed mid-load rejects E_DISCONNECTED [E_PANEL_CLOSED]');

  // 6. P1-03 Scenario 5: Network failure + Retry recovery (never caches rejected promise)
  const retryRes = await ev(`(async () => {
    const insp = window.inspector;
    const origLoader = insp._tabLoaders.armature;
    insp._loadedTabs.delete('armature');
    insp._tabLoadPromises.delete('armature');
    let failOnce = true;
    insp._tabLoaders.armature = async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('Simulated 503 network error');
      }
      return origLoader();
    };

    const firstAttempt = await window.agent.ui.openPanel('inspector.armature');
    const hasErrorUi = Boolean(document.getElementById('btn-insp-retry-tab'));
    const errAttr = document.getElementById('properties-content-body')?.dataset.inspectorTabError;

    // Second attempt must retry (not return cached rejection) and mount real Armature tab!
    const retryAttempt = await window.agent.ui.openPanel('inspector.armature');
    insp._tabLoaders.armature = origLoader;
    return {
      firstOk: Boolean(firstAttempt?.ok),
      firstCode: firstAttempt?.error?.code,
      firstHasLoadReason: /E_LOAD_FAILED/.test(firstAttempt?.error?.message || ''),
      hasErrorUi,
      errAttr,
      retryOk: Boolean(retryAttempt?.ok && retryAttempt?.data?.readiness?.ok),
      hasAutoSkinBtn: Boolean(document.getElementById('btn-inspector-auto-skin')),
      readyAttr: document.getElementById('properties-content-body')?.dataset.inspectorTabReady,
    };
  })()`);
  assert.deepEqual(retryRes, {
    firstOk: false,
    firstCode: 'E_DISCONNECTED',
    firstHasLoadReason: true,
    hasErrorUi: true,
    errAttr: 'true',
    retryOk: true,
    hasAutoSkinBtn: true,
    readyAttr: 'true',
  });
  console.log('PASS P1-03 network failure rejects E_DISCONNECTED [E_LOAD_FAILED] and retry recovers cleanly');

  assert.deepEqual(b.pageErrors, []);
  console.log(`ALL WAVE 2 INSPECTOR + REACT 2C + P1-03 CHECKS PASSED (${mode})`);
} finally {
  if (b) await b.close();
  await server.close();
}

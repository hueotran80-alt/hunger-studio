// Wave 1 Verification: Hybrid Dockview (1C) + Inner BSP + P1-01/P1-02 + Per-Pane 3D Pixels + Motion Isolation
// Run: node tests/test_track53_workspace_dockview.mjs [dev|dist]
import assert from 'node:assert/strict';
import { launchStudioBrowser } from './helpers/track53-browser.mjs';
import { servePython, wait } from './helpers/track50-runtime.mjs';
import { decodePngRgbaNode, analyzeRgbaPixels, assertViewportImageValid } from './track4/visual_assertions.mjs';
import {
  sanitizeAreaLayout,
  sanitizeDockviewLayout,
  sanitizeWorkspaceEntry,
  WORKSPACE_SCHEMA_VERSION,
} from '../js/core/workspace-schema.js';
import { collectNodeIds, splitLeafInTree, syncIdCounterFromTree } from '../js/ui/area-bsp.js';

const mode = process.argv[2] || 'dist';
assert.ok(['dev', 'dist'].includes(mode));

// ---------------------------------------------------------------------------
// 1. Pure Schema & P1-01 / P1-02 Unit Assertions
// ---------------------------------------------------------------------------
{
  const legacyV1 = {
    id: 'ws_legacy',
    name: 'Legacy Layout',
    baseWorkspace: 'modeling',
    dockHidden: true,
    activeDockPane: 'dock-timeline',
    sidebarSide: 'left',
    panelRatios: { sidebarVw: 25, dockDvh: 30 },
  };
  const migrated = sanitizeWorkspaceEntry(legacyV1);
  assert.equal(migrated.schemaVersion, WORKSPACE_SCHEMA_VERSION);
  assert.equal(migrated.areaTree, null);
  assert.equal(migrated.dockviewLayout, null);
  assert.equal(migrated.activeDockPane, 'dock-timeline');
  assert.equal(migrated.sidebarSide, 'left');

  // P1-01: areaTree must NOT be stripped by sanitizeWorkspaceEntry
  const withTree = sanitizeWorkspaceEntry({
    ...legacyV1,
    activeDockPane: 'dock-invalid-xss',
    areaTree: {
      version: 2,
      activeLeafId: 'area-2',
      root: {
        id: 'split-2',
        type: 'split',
        direction: 'vertical',
        ratio: 0.99, // clamped to 0.88
        a: { id: 'area-1', type: 'leaf', editorType: 'viewport3d', cameraPreset: 'persp' },
        b: { id: 'area-2', type: 'leaf', editorType: 'not-real', cameraPreset: 'top' },
      },
    },
  });
  assert.equal(withTree.activeDockPane, '');
  assert.ok(withTree.areaTree?.root?.type === 'split', 'P1-01: sanitizeWorkspaceEntry dropped areaTree');
  assert.equal(withTree.areaTree.root.ratio, 0.88);
  assert.equal(withTree.areaTree.root.b.editorType, 'viewport3d');
  assert.equal(withTree.areaTree.activeLeafId, 'area-2');

  // Malicious duplicate IDs in untrusted areaTree must be deduplicated
  const dupTree = sanitizeAreaLayout({
    activeLeafId: 'area-1',
    root: {
      id: 'dup',
      type: 'split',
      direction: 'vertical',
      ratio: 0.5,
      a: { id: 'dup', type: 'leaf', editorType: 'viewport3d' },
      b: { id: 'dup', type: 'leaf', editorType: 'viewport3d' },
    },
  });
  assert.equal(collectNodeIds(dupTree.root).size, 3, 'Sanitizer must deduplicate colliding node IDs');

  // P1-02: Splitting after restoring area-1/area-2/split-2 must NEVER generate duplicate IDs
  syncIdCounterFromTree(withTree.areaTree.root);
  const splitRes = splitLeafInTree(withTree.areaTree.root, 'area-2', 'horizontal', 0.5);
  const allIds = collectNodeIds(splitRes.node);
  assert.equal(allIds.size, 5, 'P1-02: Split after restore generated duplicate node IDs');

  assert.equal(sanitizeAreaLayout({root:{type:'leaf',id:'only',editorType:'graph-editor'}}),null);
  assert.equal(sanitizeDockviewLayout({
    grid: {width:1280,height:720,orientation:'HORIZONTAL',root:{type:'leaf',data:{id:'g',views:['inspector']}}},
    panels: {viewport:{id:'viewport'}, inspector:{id:'inspector'}},
    floatingGroups: [{data:{id:'floating',views:['viewport']},position:{width:300,height:240}}],
  }),null);
  // Dockview layout without viewport must be rejected
  assert.equal(
    sanitizeDockviewLayout({
      grid: { width: 1280, height: 720, orientation: 'HORIZONTAL', root: { type: 'leaf', size: 300, data: { id: 'g1', views: ['outliner'], activeView: 'outliner' } } },
      panels: { outliner: { id: 'outliner', contentComponent: 'outliner' } },
      activeGroup: 'g1',
    }),
    null,
    'Dockview layout missing mandatory viewport must be rejected'
  );
  console.log('PASS unit schema + P1-01 + P1-02');
}

// ---------------------------------------------------------------------------
// 2. Real Chromium Browser Verification (SwiftShader)
// ---------------------------------------------------------------------------
const server = await servePython(mode === 'dist' ? 'dist' : '.');
let b;
try {
  b = await launchStudioBrowser();
  await b.call('Network.enable');
  await b.call('Network.setBlockedURLs', { urls: ['https://*', 'wss://*'] });
  const setSize = (width, height) =>
    b.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const ev = (expr) => b.evalAsync(expr, 30000);
  const until = (expr) =>
    ev(`(async()=>{for(let i=0;i<140;i++){if(${expr})return true;await new Promise(r=>setTimeout(r,50))}return false})()`);

  // Helper: capture & verify individual 3D pane pixels (never whole-page screenshot)
  async function assertEach3DPanePixels(label, expectedCount) {
    await ev('(async()=>{engine.requestRender(); await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))); return true})()');
    await wait(120);
    const rects = await ev(`(() => {
      const host = document.getElementById('viewport-canvas-host');
      const leaves = [...document.querySelectorAll('.area-leaf[data-editor-type="viewport3d"]')];
      const targets = leaves.length ? leaves.map(el => ({ id: el.dataset.areaId, r: (el.querySelector('.area-pane-viewport') || el).getBoundingClientRect() }))
        : [{ id: 'area-main', r: host.getBoundingClientRect() }];
      return targets.map(({ id, r }) => ({
        id,
        clip: { x: r.x + r.width * 0.2, y: r.y + r.height * 0.2, width: Math.max(16, r.width * 0.6), height: Math.max(16, r.height * 0.6), scale: 1 }
      }));
    })()`);
    assert.equal(rects.length, expectedCount, `${label}: expected ${expectedCount} 3D panes, got ${rects.length}`);
    for (const { id, clip } of rects) {
      const { data } = await b.call('Page.captureScreenshot', { format: 'png', clip });
      const { width, height, rgba } = decodePngRgbaNode(data);
      assertViewportImageValid(analyzeRgbaPixels(width, height, rgba), `${label}:${id}`);
    }
    console.log(`PASS per-pane 3D pixels (${label}, ${rects.length} panes)`);
  }

  // --- Phase A: Motion Boot Isolation (0 B Dockview, 0 B React, AUD-UI-05) ---
  await setSize(1280, 720);
  await b.navigate(server.baseUrl + '/index.html?workspace=motion&lang=en', 900);
  assert.ok(await until('window.app?.currentWorkspace==="motion" && window.engine?._rendererReady'), 'motion boot');
  const motionAudit = await ev(`(() => {
    const res = performance.getEntriesByType('resource').filter(r => r.name.endsWith('.js'));
    const names = res.map(r => new URL(r.name).pathname.split('/').pop());
    const jsBytes = res.reduce((s, r) => s + (r.decodedBodySize || 0), 0);
    const hasDockview = names.some(n => /dockview/i.test(n));
    const hasShell = names.some(n => /\\/shell[-.]/.test('/' + n) && !n.includes('loader') && !n.includes('focus'));
    const hasVrm = names.some(n => /vrm-adapter|GLTFLoader/i.test(n));
    const helpAiHidden = getComputedStyle(document.getElementById('btn-help-ai')).display === 'none';
    const helpSettingsHidden = getComputedStyle(document.getElementById('btn-help-ai-settings')).display === 'none';
    document.getElementById('btn-dock-tabs-menu')?.click();
    const overflowItems = [...document.querySelectorAll('#dock-tabs-overflow-menu .dock-overflow-item')].map(b => b.dataset.pane);
    document.getElementById('btn-dock-tabs-menu')?.click();
    return {
      dockviewActive: document.body.classList.contains('dockview-active'),
      hasDockview, hasShell, hasVrm, jsBytes,
      helpAiHidden, helpSettingsHidden, overflowItems,
    };
  })()`);
  assert.equal(motionAudit.dockviewActive, false, 'Dockview must not activate in Motion');
  assert.equal(motionAudit.hasDockview, false, 'Motion boot must NOT fetch Dockview');
  assert.equal(motionAudit.hasShell, false, 'Motion boot must NOT fetch React shell');
  assert.equal(motionAudit.hasVrm, false, 'Motion boot must NOT eagerly fetch vrm-adapter/GLTFLoader');
  assert.equal(motionAudit.helpAiHidden, true, 'AUD-UI-05: #btn-help-ai must stay hidden in Motion');
  assert.equal(motionAudit.helpSettingsHidden, true, 'AUD-UI-05: #btn-help-ai-settings must stay hidden in Motion');
  assert.ok(
    motionAudit.overflowItems.length === 2 && motionAudit.overflowItems.includes('dock-mocap') && motionAudit.overflowItems.includes('dock-timeline'),
    `AUD-UI-05: Motion Panels menu leaked advanced tabs: ${JSON.stringify(motionAudit.overflowItems)}`
  );
  console.log('PASS Motion isolation + AUD-UI-05', { jsBytes: motionAudit.jsBytes, overflow: motionAudit.overflowItems });

  // --- Phase B: Layout Boot Hybrid 1C Ownership + Canvas Continuity + Floating/Docking/Responsive ---
  await b.navigate(server.baseUrl + '/index.html?workspace=layout&lang=vi', 1000);
  assert.ok(await until('window.app?._advancedLoaded && window.dockviewWorkspace?.isActive && window.engine?._rendererReady'), 'layout dockview boot');
  const bootInfo = await ev(`(() => {
    window.__origCanvas = engine.renderer.domElement;
    const res = performance.getEntriesByType('resource').filter(r => r.name.endsWith('.js'));
    const names = res.map(r => new URL(r.name).pathname.split('/').pop());
    return {
      jsBytes: res.reduce((s, r) => s + (r.decodedBodySize || 0), 0),
      panelIds: dockviewWorkspace.api.panels.map(p => p.id).sort(),
      legacyResizerHidden: getComputedStyle(document.getElementById('resizer-sidebar')).display === 'none',
      hasVrm: names.some(n => /vrm-adapter|GLTFLoader/i.test(n)),
      hasShell: names.some(n => /^shell[-.]/.test(n) && !n.includes('loader') && !n.includes('focus')),
      viewportHeaderHidden: dockviewWorkspace.api.getPanel('viewport').group.header.hidden,
    };
  })()`);
  assert.deepEqual(bootInfo.panelIds, ['bottom-dock', 'inspector', 'outliner', 'viewport']);
  assert.equal(bootInfo.legacyResizerHidden, true, 'Legacy resizer must be hidden when Dockview owns layout');
  assert.equal(bootInfo.hasVrm, false, 'Layout cold boot must NOT eagerly fetch vrm-adapter/GLTFLoader');
  assert.equal(bootInfo.hasShell, false, 'Layout cold boot must NOT eagerly fetch React shell');
  assert.equal(bootInfo.viewportHeaderHidden, true, 'Sole viewport group header should stay clean/hidden');
  console.log('PASS Layout Hybrid 1C boot', { mode, jsBytes: bootInfo.jsBytes });

  await assertEach3DPanePixels('initial-single', 1);

  // Split BSP inner viewport -> 2 panes, verify per-pane pixels
  await ev(`(() => {
    const newLeaf = areaManager.splitLeaf('area-main', 'vertical', 0.62, false, { cameraPreset: 'top' });
    if (!newLeaf) throw Error('BSP split failed');
    return true;
  })()`);
  await assertEach3DPanePixels('bsp-split-2', 2);

  // Float Inspector while BSP split is active -> verify canvas unchanged & BOTH 3D panes valid
  const floatCheck = await ev(`(async () => {
    const ok = dockviewWorkspace.floatPanel('inspector', { width: 320, height: 340, x: 420, y: 40 });
    for (let i = 0; i < 30; i++) {
      if (document.getElementById('inspector-panel').getBoundingClientRect().width >= 200) break;
      await new Promise(r => setTimeout(r, 20));
    }
    const p = dockviewWorkspace.api.getPanel('inspector');
    return {
      ok,
      floating: p?.group?.api?.location?.type === 'floating',
      sameCanvas: engine.renderer.domElement === window.__origCanvas && window.__origCanvas.isConnected,
      inspectorVisible: document.getElementById('inspector-panel').getBoundingClientRect().width >= 200,
    };
  })()`);
  assert.deepEqual(floatCheck, { ok: true, floating: true, sameCanvas: true, inspectorVisible: true });
  await assertEach3DPanePixels('bsp-split-2-with-float', 2);

  // Dock Inspector back + Sidebar left/right + Bottom Dock hide/show + Quad View 4-pane pixel check
  const dockOps = await ev(`(async () => {
    dockviewWorkspace.dockPanelBack('inspector');
    app.userPreferences.update({ sidebarSide: 'left' });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const leftSideOk = document.getElementById('outliner-panel').getBoundingClientRect().left <
      document.querySelector('.blender-viewport-container').getBoundingClientRect().left;
    app.userPreferences.update({ sidebarSide: 'right' });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    app.blenderProTools.toggleBottomDock(true);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const dockHiddenOk = !dockviewWorkspace.api.getPanel('bottom-dock') && document.body.classList.contains('app-no-bottom-dock');
    app.blenderProTools.toggleBottomDock(false);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const dockRestoredOk = Boolean(dockviewWorkspace.api.getPanel('bottom-dock')) && !document.body.classList.contains('app-no-bottom-dock');
    areaManager.toggleQuadView();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      leftSideOk, dockHiddenOk, dockRestoredOk,
      sameCanvas: engine.renderer.domElement === window.__origCanvas && window.__origCanvas.isConnected,
    };
  })()`);
  assert.deepEqual(dockOps, { leftSideOk: true, dockHiddenOk: true, dockRestoredOk: true, sameCanvas: true });
  await assertEach3DPanePixels('quad-view-4', 4);

  // A nonblank image can still belong to the wrong camera. Move only the
  // perspective camera and compare the centers, excluding gizmos and labels.
  const rects = await ev(`areaManager.getViewportPanes().map(p => {
    const r=p.viewportEl.getBoundingClientRect();
    return { id:p.id, perspective:p.camera.isPerspectiveCamera===true,
      x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2) };
  })`);
  assert.equal(rects.filter(p=>p.perspective).length,1);
  const snapshots = async () => {
    await wait(250);
    const {data}=await b.call('Page.captureScreenshot',{format:'png'});
    return decodePngRgbaNode(data);
  };
  const before = await snapshots();
  const selected = rects.find(p=>p.perspective);
  await ev(`(() => {
    const p=areaManager.getPaneAtClientPoint(${selected.x},${selected.y});
    window.originalPosition=p.camera.position.clone();
    p.camera.position.multiplyScalar(0.4);
    p.controls.update(); engine.requestRender(); return true;
  })()`);
  const after = await snapshots();
  for (const p of rects) {
    let changed=0;
    for(let y=p.y-55;y<p.y+55;y++) for(let x=p.x-100;x<p.x+100;x++) {
      const i=4*(before.width*y+x);
      if(Math.abs(before.rgba[i]-after.rgba[i])>12) changed++;
    }
    assert.ok(p.perspective ? changed>500 : changed<120, 'camera ownership '+p.id+' changed='+changed);
  }
  await ev(`(() => {
    const p=areaManager.getPaneAtClientPoint(${selected.x},${selected.y});
    p.camera.position.copy(window.originalPosition); p.controls.update(); return true;
  })()`);
  console.log('PASS Quad camera ownership');
  // Exit Quad View back to 2-pane split, switch activeDockPane to timeline, save Custom Workspace
  const savedWs = await ev(`(() => {
    areaManager.toggleQuadView();
    document.querySelector('.dock-tab[data-pane="dock-timeline"]')?.click();
    dockviewWorkspace.floatPanel('outliner', { width: 280, height: 240, x: 40, y: 40 });
    const ws = app.userPreferences.saveCustomWorkspace({
      name: 'Hybrid 5.3 Test',
      baseWorkspace: 'layout',
      dockHidden: false,
      activeDockPane: 'dock-timeline',
      sidebarSide: 'right',
      panelRatios: { sidebarVw: 22, dockDvh: 26 },
      dockviewLayout: dockviewWorkspace.exportLayout(),
      areaTree: areaManager.exportLayout(),
    });
    const stored = JSON.parse(localStorage.getItem('hunger_user_prefs_v1'));
    const storedWs = stored.savedWorkspaces.find(w => w.id === ws.id);
    return {
      id: ws.id,
      hasAreaTreeInStorage: Boolean(storedWs?.areaTree?.root?.type === 'split'),
      hasDockviewInStorage: Boolean(storedWs?.dockviewLayout?.panels?.viewport && storedWs?.dockviewLayout?.floatingGroups?.length === 1),
    };
  })()`);
  assert.equal(savedWs.hasAreaTreeInStorage, true, 'P1-01: areaTree lost in localStorage');
  assert.equal(savedWs.hasDockviewInStorage, true, 'dockviewLayout lost in localStorage');

  // Responsive shrink 860 -> back to 1280 without losing WebGPU canvas
  await setSize(860, 720);
  await until('window.innerWidth <= 1024 && !dockviewWorkspace.isActive');
  const mobileCheck = await ev(`(() => {
    const suspended = !dockviewWorkspace.isActive && !document.body.classList.contains('dockview-active');
    document.getElementById('btn-drawer-sidebar').click();
    const drawerOpen = document.getElementById('sidebar-right').getBoundingClientRect().width > 0 &&
      document.getElementById('sidebar-right').contains(document.getElementById('inspector-panel'));
    document.getElementById('btn-drawer-sidebar').click();
    return { innerW: window.innerWidth, suspended, drawerOpen, sameCanvas: engine.renderer.domElement === window.__origCanvas && window.__origCanvas.isConnected };
  })()`);
  assert.deepEqual(mobileCheck, { innerW: 860, suspended: true, drawerOpen: true, sameCanvas: true });

  await setSize(1280, 720);
  await until('window.innerWidth > 1024 && dockviewWorkspace.isActive');
  assert.equal(await ev('dockviewWorkspace.isActive && engine.renderer.domElement === window.__origCanvas && window.__origCanvas.isConnected'), true);

  // --- Phase C: Full Reload -> Apply Custom Workspace -> Edit BSP (Split/Swap/Join) -> Save Again (P1-01 + P1-02) ---
  await b.navigate(server.baseUrl + '/index.html?workspace=layout&lang=vi', 1000);
  assert.ok(await until('window.app?._advancedLoaded && window.dockviewWorkspace?.isActive && window.engine?._rendererReady'), 'reloaded layout');
  assert.equal(await ev('areaManager.getViewportPanes().length'), 2, 'automatic BSP restore before applying custom workspace');
  const roundTrip = await ev(`(async () => {
    const origCanvas = engine.renderer.domElement;
    const saved = app.userPreferences.get('savedWorkspaces').find(w => w.id === ${JSON.stringify(savedWs.id)});
    if (!saved) throw Error('Saved workspace missing after reload');
    await app._applyCustomWorkspace(saved);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

    const restoredLeaves = [...document.querySelectorAll('.area-leaf')].map(el => el.dataset.areaId);
    const outlinerFloating = dockviewWorkspace.api.getPanel('outliner')?.group?.api?.location?.type === 'floating';
    const timelineActive = document.querySelector('.dock-tab.active')?.dataset?.pane === 'dock-timeline';

    // P1-02: Continue editing after restore (split + swap + join) and verify 0 duplicate IDs
    const extra = areaManager.splitLeaf(restoredLeaves[1], 'horizontal', 0.5);
    const ids = [];
    const walk = (n) => { if (!n) return; ids.push(n.id); if (n.type === 'split') { walk(n.a); walk(n.b); } };
    walk(areaManager.root);
    const uniqueCount = new Set(ids).size;

    // Dock outliner back, join extra pane, and save updated workspace again
    dockviewWorkspace.dockPanelBack('outliner');
    const joined = areaManager.joinLeaves(restoredLeaves[1], extra.id);
    const updated = app.userPreferences.saveCustomWorkspace({
      ...saved,
      dockviewLayout: dockviewWorkspace.exportLayout(),
      areaTree: areaManager.exportLayout(),
    });
    return {
      restoredLeafCount: restoredLeaves.length,
      outlinerFloating,
      timelineActive,
      totalIdsAfterSplit: ids.length,
      uniqueIdsAfterSplit: uniqueCount,
      joined,
      updatedHasBoth: Boolean(updated?.areaTree?.root?.type === 'split' && updated?.dockviewLayout?.panels?.viewport),
      sameCanvas: engine.renderer.domElement === origCanvas && origCanvas.isConnected,
    };
  })()`);
  assert.deepEqual(roundTrip, {
    restoredLeafCount: 2,
    outlinerFloating: true,
    timelineActive: true,
    totalIdsAfterSplit: 5,
    uniqueIdsAfterSplit: 5,
    joined: true,
    updatedHasBoth: true,
    sameCanvas: true,
  });
  await assertEach3DPanePixels('post-reload-restored-2', 2);

  assert.deepEqual(await ev(`(async()=>{
    const host=dockviewWorkspace, canvas=engine.domElement;
    const id=areaManager.root.b.id;
    areaManager.setLeafEditorType(id,'graph-editor');
    await app.setWorkspace('motion');
    const isolated=areaManager.isSingleFullViewport() && !host.isActive && !document.querySelector('.area-leaf #graph-editor');
    await app.setWorkspace('layout');
    const restored=areaManager.root.b?.editorType==='graph-editor' && !!document.querySelector('.area-leaf #graph-editor');
    areaManager.resetToSingleViewport();
    host.resetLayout();
    const api=host.api;
    api.getPanel('outliner').api.moveTo({group:api.getPanel('viewport').group,position:'center'});
    api.getPanel('viewport').api.setActive();
    const protectedTab=!!api.getPanel('viewport').group.element.querySelector('.dv-studio-tab');
    const outcomes=[];
    for(const name of ['outliner','inspector']){
      api.getPanel(name).api.close();
      if(api.getPanel(name))throw Error('Panel did not close: '+name);
      const result=await agent.ui.openPanel(name);
      outcomes.push(!!(result.ok && api.getPanel(name) && document.getElementById(name+'-panel').offsetWidth));
    }
    return {isolated,restored,protectedTab,outcomes,live:canvas===engine.domElement&&canvas.offsetWidth>0&&canvas.offsetHeight>0};
  })()`),{isolated:true,restored:true,protectedTab:true,outcomes:[true,true],live:true});
  assert.deepEqual(b.pageErrors, []);
  console.log(`ALL WAVE 1 HYBRID DOCKVIEW + BSP + P1-01/P1-02 CHECKS PASSED (${mode})`);
} finally {
  await b?.close();
  await server.close();
}

#!/usr/bin/env node
/**
 * Track 5.4 Verification: Approved UI/UX Redesign, Blender Vertex/Edge/Face/Tri
 * Statistics (Object + Edit Mode + Overlay Toggle + VI/EN), Docked/Sheet Copilot,
 * Export CTA, and Zero-Fixed-Frame Responsive Mobile/Tablet Layout.
 *
 * Usage: node tests/test_track54_redesign_stats_mobile.mjs [dist|dev]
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
  await b.call('Network.setBlockedURLs', { urls: ['https://*', 'wss://*'] });
  const resize = (width, height) =>
    b.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const ev = (expr) => b.evalAsync(expr, 30000);
  const waitFrames = () => ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');

  await resize(1440, 900);
  await b.navigate(`${server.baseUrl}/index.html?workspace=layout&lang=en`, 900);

  const boot = await ev(`(async () => {
    for (let i = 0; i < 160; i++) {
      if (window.app?._advancedLoaded && window.viewportStats && window.editMode && window.sceneManager) break;
      await new Promise(r => setTimeout(r, 100));
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const jsBytes = performance.getEntriesByType('resource')
      .filter(r => r.name.includes('.js'))
      .reduce((s, r) => s + (r.decodedBodySize || 0), 0);
    return {
      ready: Boolean(window.viewportStats && window.editMode && window.aiCopilot),
      jsBytes,
      overlay: document.getElementById('viewport-stats-overlay')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
      statusBar: document.getElementById('status-bar-stats')?.textContent?.trim() || '',
      headerStatsHidden: getComputedStyle(document.querySelector('.blender-header-right .header-stat')).display === 'none',
      hasExportBtn: Boolean(document.getElementById('btn-header-export')),
      hasCopilotBtn: Boolean(document.getElementById('btn-header-copilot')),
    };
  })()`);

  assert.equal(boot.ready, true, 'Track 5.4 subsystems must boot');
  assert.equal(boot.headerStatsHidden, true, 'Legacy header stats should defer to Blender overlay + status bar');
  assert.equal(boot.hasExportBtn, true, 'Header Export CTA must exist');
  assert.equal(boot.hasCopilotBtn, true, 'Header AI Copilot CTA must exist');
  if (mode === 'dist') {
    assert.ok(boot.jsBytes <= BASELINE_52_JS_BYTES, `JS budget exceeded: ${boot.jsBytes} > ${BASELINE_52_JS_BYTES}`);
  }
  assert.equal(boot.statusBar, 'Objects: 1/2 | Verts: 8 | Edges: 12 | Faces: 6 | Tris: 12', `Unexpected default Cube status bar: ${boot.statusBar}`);
  assert.ok(boot.overlay.includes('Objects1/2') && boot.overlay.includes('Vertices8') && boot.overlay.includes('Edges12') && boot.overlay.includes('Faces6') && boot.overlay.includes('Triangles12'), `Unexpected Cube overlay: ${boot.overlay}`);
  console.log('PASS Object Mode default Cube stats + JS budget', { mode, jsBytes: boot.jsBytes, deltaVs52: boot.jsBytes - BASELINE_52_JS_BYTES });

  // Spawn UV Sphere and confirm live topology stats increment accurately
  const afterSphere = await ev(`(async () => {
    window.studio.addSphere({ x: 3, y: 1, z: 0, name: 'UV Sphere Test' });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      statusBar: document.getElementById('status-bar-stats')?.textContent?.trim() || '',
      values: ['verts','edges','faces','tris'].map(k => document.getElementById('vp-stat-'+k).textContent),
    };
  })()`);
  const labels = ['Verts','Edges','Faces','Tris'];
  afterSphere.values.forEach((value, i) => {
    assert.ok(Number(value.replace(/[^0-9]/g, '')) > [8,12,6,12][i], labels[i]+' did not increase');
    assert.ok(afterSphere.statusBar.split(' | ').includes(labels[i]+': '+value), afterSphere.statusBar);
  });
  console.log('PASS UV Sphere live stats update', afterSphere.statusBar);

  // Undo UV Sphere, enter Edit Mode on default Cube, select 4 vertices -> verify selected/total 4/8
  const editStats = await ev(`(async () => {
    window.sceneManager.undo();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const cube = window.sceneManager.getAllObjects().find(o => o.isMesh && o.name === 'Cube');
    if (!cube) throw Error('Default Cube missing');
    window.sceneManager.select(cube);
    await window.editMode.enter(cube);
    window.editMode.selectedVertices.clear();
    for (let i = 0; i < 4; i++) window.editMode.selectedVertices.add(i);
    window.editMode.setMode('vertex');
    window.editMode.updateVisuals();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const inside = {
      statusBar: document.getElementById('status-bar-stats')?.textContent?.trim() || '',
      overlay: document.getElementById('viewport-stats-overlay')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
    };
    window.editMode.selectedFaces.clear();
    window.editMode.selectedFaces.add(0);
    window.editMode.setMode('face');
    window.editMode.updateVisuals();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const faceMode = document.getElementById('status-bar-stats')?.textContent?.trim() || '';
    window.editMode.exit();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const exited = document.getElementById('status-bar-stats')?.textContent?.trim() || '';
    return { inside, faceMode, exited };
  })()`);
  assert.ok(editStats.inside.statusBar.includes('Verts: 4/8') && editStats.inside.statusBar.includes('Edges: 0/12'), `Edit Mode vertex selection mismatch: ${editStats.inside.statusBar}`);
  assert.ok(editStats.inside.overlay.includes('Vertices4/8'), `Edit Mode overlay mismatch: ${editStats.inside.overlay}`);
  assert.ok(editStats.faceMode.includes('Faces: 1/6'), `Edit Mode face selection mismatch: ${editStats.faceMode}`);
  assert.equal(editStats.exited, 'Objects: 1/2 | Verts: 8 | Edges: 12 | Faces: 6 | Tris: 12', `Exit Edit Mode must restore Object stats: ${editStats.exited}`);
  console.log('PASS Edit Mode selected/total stats + exit restore');

  // Toggle overlay checkbox off/on
  const toggleRes = await ev(`(async () => {
    const chk = document.getElementById('check-viewport-stats');
    const ov = document.getElementById('viewport-stats-overlay');
    const sb = document.getElementById('status-bar-stats');
    chk.checked = false;
    chk.dispatchEvent(new Event('change', { bubbles: true }));
    const hiddenWhenOff = ov.hidden && getComputedStyle(ov).display === 'none' && sb.offsetHeight > 0;
    chk.checked = true;
    chk.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const shownWhenOn = !ov.hidden && getComputedStyle(ov).display !== 'none';
    return { hiddenWhenOff, shownWhenOn };
  })()`);
  assert.deepEqual(toggleRes, { hiddenWhenOff: true, shownWhenOn: true });
  console.log('PASS Overlays Statistics toggle');

  // VI translation check
  const viRes = await ev(`(async () => {
    document.getElementById('btn-lang-toggle').click();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const vi = {
      statusBar: document.getElementById('status-bar-stats')?.textContent?.trim() || '',
      overlay: document.getElementById('viewport-stats-overlay')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
      exportText: document.getElementById('btn-header-export')?.textContent?.trim() || '',
      toolsText: document.getElementById('btn-mobile-tools')?.textContent?.trim() || '',
    };
    document.getElementById('btn-lang-toggle').click();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return vi;
  })()`);
  assert.ok(viRes.statusBar.includes('Đối tượng: 1/2') && viRes.statusBar.includes('Đỉnh: 8') && viRes.statusBar.includes('Cạnh: 12') && viRes.statusBar.includes('Mặt: 6') && viRes.statusBar.includes('Tam giác: 12'), `VI status bar mismatch: ${viRes.statusBar}`);
  assert.ok(viRes.overlay.includes('Đỉnh8') && viRes.overlay.includes('Tam giác12'), `VI overlay mismatch: ${viRes.overlay}`);
  assert.equal(viRes.exportText, 'Xuất 3D');
  assert.equal(viRes.toolsText, 'Công cụ');
  console.log('PASS EN <-> VI i18n parity for stats, Export, and Tools');

  // Header AI Copilot docked drawer & Export CTA check on Desktop
  const ctaRes = await ev(`(async () => {
    document.getElementById('btn-header-copilot').click();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const panel = document.querySelector('.blender-copilot-panel');
    const pr = panel?.getBoundingClientRect();
    const ta = document.getElementById('copilot-input')?.getBoundingClientRect();
    const outRect = document.getElementById('outliner-panel')?.getBoundingClientRect();
    const floatingLeftClear = Boolean(panel && !panel.classList.contains('hidden') && pr.left >= 40 && (!outRect || pr.right <= outRect.left + 1) && pr.width >= 350 && pr.width <= 420);
    const fullWidthComposer = Boolean(ta && pr && ta.width >= pr.width - 44);
    const titleEl = panel?.querySelector('.copilot-title');
    const actionsEl = panel?.querySelector('.copilot-actions');
    const headerUnclipped = Boolean(titleEl && actionsEl && titleEl.getBoundingClientRect().right <= actionsEl.getBoundingClientRect().left + 1);
    document.getElementById('copilot-btn-expand')?.click();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const ex = panel?.getBoundingClientRect();
    const hdrH = document.querySelector('.blender-header')?.getBoundingClientRect()?.height || 0;
    const expandedOk = Boolean(panel?.classList.contains('copilot-expanded') && ex && Math.abs(ex.width - window.innerWidth) <= 2 && ex.top >= 28 && Math.abs(ex.top - hdrH) <= 2);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const collapsedEsc = Boolean(!panel?.classList.contains('copilot-expanded'));
    document.getElementById('btn-header-copilot').click();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const closed = Boolean(panel?.classList.contains('hidden'));
    document.getElementById('btn-header-export').click();
    const exportSelector = 'dialog:modal #hunger-export-options-overlay:not([hidden])';
    for (let i=0; i<150 && !document.querySelector(exportSelector); i++) await new Promise(r=>setTimeout(r, 40));
    const overlay = document.querySelector(exportSelector);
    const exportOpen = !!overlay && overlay.contains(document.activeElement) && overlay.getBoundingClientRect().height>0;
    overlay?.querySelector('#exp-dlg-cancel').click();
    if (document.querySelector('dialog:modal')) throw Error('Export modal leaked after cancellation');
    return { floatingLeftClear, fullWidthComposer, headerUnclipped, expandedOk, collapsedEsc, closed, exportOpen };
  })()`);
  assert.deepEqual(ctaRes, {
    floatingLeftClear: true, fullWidthComposer: true, headerUnclipped: true,
    expandedOk: true, collapsedEsc: true, closed: true, exportOpen: true,
  }, JSON.stringify(ctaRes));
  console.log('PASS Desktop floating-left/fullscreen AI Copilot + sleek composer + Export CTA');

  // Verify Bugs 1, 2, and 4: Dockview viewport drop lock/escape, No-Shader clay toggle, and Studio budget default
  const uxFixes = await ev(`(async () => {
    const dv = window.dockviewWorkspace;
    const vp = dv?.api?.getPanel('viewport');
    const out = dv?.api?.getPanel('outliner');
    let prevented = false;
    dv?.api?.component?._onWillShowOverlay?.fire?.({
      group: vp?.group, position: 'center', kind: 'tab',
      preventDefault() { prevented = true; },
    });
    // Force legacy trapped panel inside viewport group and verify header visible + dockPanelBack escapes
    let escapedOk = false;
    if (vp && out) {
      out.api.moveTo({ group: vp.group, position: 'center' });
      const hdrVisible = !vp.group.header.hidden;
      const escaped = dv.dockPanelBack('outliner');
      escapedOk = hdrVisible && escaped && out.group !== vp.group;
    }
    // No-Shader clay toggle + restore on switching to material
    const noBtn = document.getElementById('btn-toggle-no-shader');
    noBtn.click();
    const clayOn = Boolean(app.noShaderModeActive && matcapStudio.isMatCapActive && noBtn.getAttribute('aria-pressed') === 'true' && engine.renderer.shadowMap.enabled === false);
    noBtn.click();
    const clayOff = Boolean(!app.noShaderModeActive && !matcapStudio.isMatCapActive && noBtn.getAttribute('aria-pressed') === 'false');
    noBtn.click();
    app.setShadingMode('material');
    const autoRestoredOnMaterial = Boolean(!app.noShaderModeActive && !matcapStudio.isMatCapActive);
    app.setShadingMode('solid');
    // Budget default tier = studio, green on default scene, Mesh Tex / HDRI breakdown visible
    const bChip = document.getElementById('stat-budget-chip');
    const tierDefault = app.budgetHud?.tier;
    bChip?.click();
    const popText = document.getElementById('viewport-budget-popover')?.textContent || '';
    bChip?.click();
    const bd = dv?.api?.getPanel('bottom-dock');
    const bottomDockHeaderHidden = Boolean(bd?.group?.header?.hidden);
    const dropOverlay = document.getElementById('viewport-drop-overlay');
    const vpContainer = dropOverlay.parentElement;
    // Dockview cancels dragover in capture before the viewport sees it.
    // Attribute cancellation to the actual listener and preserve native dispatch.
    const drag = (type, dataTransfer, wantsFile) => {
      const event = new DragEvent(type, {bubbles:true, cancelable:true, dataTransfer});
      let handledAtHost=false, reachedParent=false;
      const prevent=event.preventDefault;
      event.preventDefault=function() {
        if (this.currentTarget === vpContainer) handledAtHost=true;
        return prevent.call(this);
      };
      const parent = () => { reachedParent = true; };
      const outer = vpContainer.parentElement;
      outer.addEventListener(type,parent);
      try {
        vpContainer.dispatchEvent(event);
      } finally {
        outer.removeEventListener(type,parent);
      }
      if (handledAtHost !== wantsFile || reachedParent === wantsFile) {
        throw Error('Unexpected drag owner: '+JSON.stringify({type,wantsFile,handledAtHost,reachedParent}));
      }
    };
    const text = new DataTransfer();
    text.setData('text/plain', 'Panel');
    drag('dragenter',text,false);
    drag('dragover',text,false);
    const ignoresNonFileDrag = !dropOverlay.classList.contains('active');
    drag('dragleave',text,false);
    const files = new DataTransfer();
    files.items.add(new File(['mesh'], 'mesh.obj'));
    drag('dragenter',files,true);
    drag('dragover',files,true);
    const shown = dropOverlay.classList.contains('active');
    drag('dragleave',files,true);
    const acceptsFiles = vpContainer.id === 'viewport-canvas-host' && shown && !dropOverlay.classList.contains('active');
    const hasLabeledAxisSprites = ['posX','posY','posZ'].every(type => {
      const label = engine.viewHelper.children.find(c => c.userData.type === type);
      const pixels = label.material.map.image.getContext('2d').getImageData(24,24,16,16).data;
      for (let i=0; i<pixels.length; i+=4) {
        if (pixels[i+3]>240 && Math.max(pixels[i],pixels[i+1],pixels[i+2])<55) return true;
      }
      return false;
    });
    return {
      prevented, escapedOk, clayOn, clayOff, autoRestoredOnMaterial,
      tierDefault, hasBreakdown: popText.includes('Mesh Tex') && popText.includes('Env HDRI'),
      bottomDockHeaderHidden, ignoresNonFileDrag, acceptsFiles, hasLabeledAxisSprites,
    };
  })()`);
  assert.deepEqual(uxFixes, {
    prevented: true, escapedOk: true, clayOn: true, clayOff: true, autoRestoredOnMaterial: true,
    tierDefault: 'studio', hasBreakdown: true,
    bottomDockHeaderHidden: true, ignoresNonFileDrag: true, acceptsFiles: true, hasLabeledAxisSprites: true,
  }, JSON.stringify(uxFixes));
  console.log('PASS Dockview hidden Panels bar + file-only drop guard + XYZ ViewHelper + No-Shader + Studio VRAM');

  // Verify hit testing at the bottom of the portal, including after resize.
  await resize(1280, 720);
  await waitFrames();
  await ev("document.getElementById('btn-shading-popover').click();true");
  for (const [width,height] of [[1280,720],[820,560]]) {
    await resize(width,height);
    await waitFrames();
    const reachable=await ev(`(async()=>{
      const panel=document.getElementById('viewport-shading-popover');
      panel.scrollTop=panel.scrollHeight;
      await new Promise(r=>setTimeout(r,200));
      const rect=panel.getBoundingClientRect();
      const last=[...panel.querySelectorAll('button,select,input')].filter(el=>el.getClientRects().length).at(-1);
      const r=last.getBoundingClientRect();
      const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      return panel.parentElement===document.body && rect.bottom<=innerHeight && r.top>=rect.top && r.bottom<=rect.bottom+1
        && panel.contains(hit) && (!panel.showPopover || panel.matches(':popover-open'));
    })()`);
    assert.equal(reachable,true,'last shading control at '+width);
  }
  await ev("document.getElementById('btn-popover-close').click();true");
  console.log('PASS Shading portal hit test at 1280x720 and 820x560');

  // Fluid zero-fixed-frame responsiveness
  const sizes = [[1440, 900], [1280, 720], [1024, 768], [860, 720], [820, 720], [390, 844], [360, 800]];
  for (const [w, h] of sizes) {
    await resize(w, h);
    await waitFrames();
    const m = await ev(`(() => {
      const header = document.querySelector('.blender-header').getBoundingClientRect();
      const vpHeader = document.querySelector('.viewport-header').getBoundingClientRect();
      const canvas = engine.renderer.domElement.getBoundingClientRect();
      const status = document.getElementById('studio-status-bar').getBoundingClientRect();
      return {
        workspaceVisible: (() => {
          const strip = document.querySelector('#workspace-tabs');
          const active = strip.querySelector('.workspace-tab.active');
          const bounds = strip.getBoundingClientRect(), r = active.getBoundingClientRect();
          return active.getAttribute('aria-pressed')==='true' && r.width>0 && r.left>=bounds.left-1 && r.right<=bounds.right+1;
        })(),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        headerH: Math.round(header.height),
        vpHeaderH: Math.round(vpHeader.height),
        canvasRatioH: canvas.height / window.innerHeight,
        statusH: Math.round(status.height),
        statusText: document.getElementById('status-bar-stats')?.textContent?.trim() || '',
      };
    })()`);
    assert.equal(m.workspaceVisible, true, 'Clipped active tab at '+w);
    assert.ok(m.overflow <= 1, `Horizontal overflow at ${w}x${h}: ${m.overflow}`);
    if (w <= 600) {
      assert.ok(m.headerH <= 80, `Phone header too tall at ${w}x${h}: ${m.headerH}px`);
      assert.ok(m.vpHeaderH <= 42, `Phone viewport header too tall at ${w}x${h}: ${m.vpHeaderH}px`);
      assert.ok(m.canvasRatioH >= 0.72, `Phone unobstructed viewport < 72% at ${w}x${h}: ${(m.canvasRatioH * 100).toFixed(1)}%`);
      assert.equal(m.statusText, 'V:8 · E:12 · F:6 · T:12', `Phone compact stats mismatch at ${w}x${h}: ${m.statusText}`);
    }
    console.log(`PASS fluid ${w}x${h}`, m);
  }

  // Phone tool rail toggle & slide-up Copilot sheet at 390x844
  await resize(390, 844);
  await waitFrames();
  const phoneInteractions = await ev(`(async () => {
    const toolsBtn = document.getElementById('btn-mobile-tools');
    const tb = document.querySelector('.blender-toolbar');
    const closedInitially = getComputedStyle(tb).display === 'none';
    toolsBtn.click();
    const openAfterClick = getComputedStyle(tb).display === 'flex';
    toolsBtn.click();
    const closedAgain = getComputedStyle(tb).display === 'none';
    document.getElementById('btn-header-copilot').click();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const cp = document.querySelector('.blender-copilot-panel');
    const cpr = cp.getBoundingClientRect();
    const sheetBottom = Math.abs(cpr.width - window.innerWidth) <= 2 && cpr.height <= window.innerHeight * 0.68 && cpr.top > 60;
    document.getElementById('btn-header-copilot').click();
    return { closedInitially, openAfterClick, closedAgain, sheetBottom };
  })()`);
  assert.deepEqual(phoneInteractions, { closedInitially: true, openAfterClick: true, closedAgain: true, sheetBottom: true });
  assert.deepEqual(b.pageErrors, [], `Page errors: ${b.pageErrors.join(' | ')}`);
  console.log('PASS Phone 390x844 Tools rail + Copilot slide-up sheet');
  console.log(`ALL TRACK 5.4 REDESIGN + BLENDER STATS + MOBILE CHECKS PASSED (${mode})`);
} finally {
  await b?.close();
  await server.close();
}

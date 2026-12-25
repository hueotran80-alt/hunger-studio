#!/usr/bin/env node
/**
 * Track 5.3 Causal Mutation Verification Suite (M1–M9)
 * Serves real workspace files over HTTP, proves ALL 9 invariants PASS on clean production code,
 * then injects 1 single-file mutant at a time (in memory, zero disk edits) and proves 9/9 KILLED.
 *
 * M1: Dockview panel dispose drops WebGPU <canvas> rescue (dockview-chrome.js)
 * M2: Dockview window.blur sash-cancel guard removed (dockview-workspace.js)
 * M3: Motion workspace isolation broken — Dockview stays active in Motion (dockview-workspace.js)
 * M4: Inspector lazy tab caches rejected promise — retry permanently fails (tab-readiness.js)
 * M5: P1-04 shortcut ownership — engine.js hijacks plain G ahead of modalTransform (engine.js)
 * M6: 3C browser-reserved combo guard removed — Ctrl+N accepted (user-preferences.js)
 * M7: P1-01 (Codex) sanitizer drops areaTree from Custom Workspace (workspace-schema.js)
 * M8: P1-02 (Codex) duplicate BSP IDs after restore + split (area-bsp.js)
 * M9: P1-03 (Codex) Agent openPanel returns success before lazy tab mounts (agent-ui.js)
 *
 * Run: node tests/test_track53_mutations.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchStudioBrowser, releaseScene } from './helpers/track53-browser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const MUTANTS = [
  {
    id: 'M1',
    name: 'Dockview dispose drops WebGPU canvas rescue',
    file: 'js/ui/dockview-chrome.js',
    find: "if (host._homes.get(panelId)?.el?.parentElement === el) host._returnToHome(panelId);",
    replace: "/* M1 mutated: do not rescue viewport container on dispose */",
    probe: `(async () => {
      const canvasBefore = app.engine.renderer.domElement;
      const vp = app.dockviewWorkspace.api.getPanel('viewport');
      app.dockviewWorkspace.api.removePanel(vp);
      const connectedAfterRemove = canvasBefore.isConnected;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      if (!canvasBefore.offsetWidth || !canvasBefore.offsetHeight) throw Error('viewport failed to recover');
      app.dockviewWorkspace.resetLayout();
      await new Promise(r => setTimeout(r, 120));
      const canvasAfter = app.engine.renderer.domElement;
      return { ok: connectedAfterRemove && canvasAfter === canvasBefore && canvasAfter.isConnected, connectedAfterRemove, sameCanvas: canvasAfter === canvasBefore };
    })()`,
  },
  {
    id: 'M2',
    name: 'Dockview window.blur sash-cancel guard',
    file: 'js/ui/dockview-workspace.js',
    find: "if (this.isActive) document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }));",
    replace: "/* M2 mutated: no pointercancel on blur */",
    probe: `(async () => {
      let fired = false;
      const fn = () => { fired = true; };
      document.addEventListener('pointercancel', fn, { once: true });
      window.dispatchEvent(new Event('blur'));
      document.removeEventListener('pointercancel', fn);
      return { ok: fired, fired };
    })()`,
  },
  {
    id: 'M3',
    name: 'Motion workspace isolates Dockview',
    file: 'js/ui/dockview-workspace.js',
    find: "document.body.classList.contains('workspace-motion') ||",
    replace: "false ||",
    probe: `(async () => {
      document.body.classList.add('workspace-motion');
      app.dockviewWorkspace._syncResponsiveState();
      await new Promise(r => setTimeout(r, 60));
      const suspended = !app.dockviewWorkspace.isActive && !document.body.classList.contains('dockview-active');
      document.body.classList.remove('workspace-motion');
      app.dockviewWorkspace._syncResponsiveState();
      await new Promise(r => setTimeout(r, 80));
      return { ok: suspended, suspended };
    })()`,
  },
  {
    id: 'M4',
    name: 'Inspector lazy tab clears rejected promise for retry',
    file: 'js/ui/inspector/tab-readiness.js',
    find: "      // Never cache rejected promises so retries recover cleanly.\n      insp._tabLoadPromises.delete(tabName);",
    replace: "      // M4 mutated: leave rejected promise cached",
    probe: `(async () => {
      const insp = app.inspector;
      app.dockviewWorkspace.api?.getPanel('inspector')?.api?.setActive?.();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 150))));
      const cube = app.sceneManager.rootContainer.children.find(o => o.isMesh);
      if (cube) app.sceneManager.select(cube);
      document.querySelector('.prop-tab-btn[data-tab="object"]')?.click();
      await new Promise(r => setTimeout(r, 40));
      const origLoader = insp._tabLoaders.data;
      let calls = 0;
      insp._loadedTabs.delete('data');
      insp._tabLoadPromises.delete('data');
      insp._tabLoaders.data = async () => {
        calls++;
        if (calls === 1) throw new Error('Simulated transient network blip');
        return origLoader();
      };
      let firstFailed = false;
      let firstErr = null;
      try {
        await insp.openTabAndWait('data', { timeoutMs: 3000 });
      } catch (err) {
        firstFailed = true;
        firstErr = err?.code || String(err);
      }
      let retryOk = false;
      let retryErr = null;
      try {
        const res = await insp.openTabAndWait('data', { timeoutMs: 4000 });
        retryOk = Boolean(res?.ok);
      } catch (err) {
        retryOk = false;
        retryErr = err?.code || String(err);
      } finally {
        insp._tabLoaders.data = origLoader;
      }
      return { ok: firstFailed && retryOk && calls === 2, firstFailed, firstErr, retryOk, retryErr, calls };
    })()`,
  },
  {
    id: 'M5',
    name: 'P1-04 engine.js yields plain G to modalTransformManager',
    file: 'js/core/engine.js',
    find: "if (!hasModalTransformOwner && !inPaintBrushMode) {",
    replace: "if (true) {",
    probe: `(async () => {
      const cube = app.sceneManager.rootContainer.children.find(o => o.isMesh);
      if (cube) app.sceneManager.select(cube);
      if (window.modalTransformManager?.isActive) window.modalTransformManager.cancel();
      document.body.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', code: 'KeyG', bubbles: true, cancelable: true }));
      const modalActive = Boolean(window.modalTransformManager?.isActive);
      if (modalActive) window.modalTransformManager.cancel();
      return { ok: modalActive, modalActive };
    })()`,
  },
  {
    id: 'M6',
    name: '3C browser-reserved shortcut Ctrl+N rejected',
    file: 'js/core/user-preferences.js',
    find: "if (!normalized || isBrowserReservedCombo(normalized)) return '';",
    replace: "if (!normalized) return '';",
    probe: `(async () => {
      const prev = app.userPreferences.getEffectiveKeybinding('newProject');
      const ret = app.userPreferences.setKeybinding('newProject', 'Ctrl+N');
      const cur = app.userPreferences.getEffectiveKeybinding('newProject');
      if (prev) app.userPreferences.setKeybinding('newProject', prev);
      else app.userPreferences.resetKeybinding('newProject');
      return { ok: ret === '' && cur !== 'Ctrl+N', ret, cur };
    })()`,
  },
  {
    id: 'M7',
    name: 'P1-01 (Codex) sanitizer preserves areaTree in Custom Workspace',
    file: 'js/core/workspace-schema.js',
    find: "    areaTree: sanitizeAreaLayout(ws.areaTree),",
    replace: "    areaTree: null,",
    probe: `(async () => {
      const tree = {
        version: 2,
        activeLeafId: 'area-1',
        root: {
          id: 'split-2', type: 'split', direction: 'vertical', ratio: 0.5,
          a: { id: 'area-main', type: 'leaf', editorType: 'viewport3d', cameraPreset: 'persp' },
          b: { id: 'area-1', type: 'leaf', editorType: 'viewport3d', cameraPreset: 'front' },
        },
      };
      const saved = app.userPreferences.saveCustomWorkspace({ id: 'mut_m7', name: 'M7 Test', areaTree: tree });
      const raw = JSON.parse(localStorage.getItem('hunger_user_prefs_v1') || '{}');
      const found = (raw.savedWorkspaces || []).find(w => w.id === 'mut_m7');
      app.userPreferences.deleteCustomWorkspace('mut_m7');
      const hasSplit = found?.areaTree?.root?.type === 'split' && found?.areaTree?.root?.b?.id === 'area-1';
      return { ok: Boolean(saved?.areaTree?.root?.type === 'split' && hasSplit), hasSplit };
    })()`,
  },
  {
    id: 'M8',
    name: 'P1-02 (Codex) no duplicate BSP node IDs after restore + split',
    file: 'js/ui/area-bsp.js',
    find: `export function syncIdCounterFromTree(root) {
  const ids = collectNodeIds(root);
  let maxNum = _nextIdCounter - 1;
  for (const id of ids) {
    const m = /-(\\d+)$/.exec(id);
    if (m) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n > maxNum) maxNum = n;
    }
  }
  _nextIdCounter = Math.max(_nextIdCounter, maxNum + 1);
  return _nextIdCounter;
}

/** Collision-proof ID generator checked against \`usedIds\` (optional Set). */
export function generateUniqueId(prefix = 'area', usedIds = null) {
  let candidate;
  do {
    candidate = \`\${prefix}-\${_nextIdCounter++}\`;
  } while (usedIds && usedIds.has(candidate));
  if (usedIds) usedIds.add(candidate);
  return candidate;
}`,
    replace: `export function syncIdCounterFromTree() {
  return _nextIdCounter;
}

export function generateUniqueId(prefix = 'area') {
  return \`\${prefix}-\${_nextIdCounter++}\`;
}`,
    probe: `(async () => {
      const am = app.areaManager;
      const restored = {
        version: 2,
        activeLeafId: 'area-main',
        root: {
          id: 'split-2', type: 'split', direction: 'vertical', ratio: 0.5,
          a: { id: 'area-main', type: 'leaf', editorType: 'viewport3d', cameraPreset: 'persp' },
          b: { id: 'area-1', type: 'leaf', editorType: 'viewport3d', cameraPreset: 'front' },
        },
      };
      am.importLayout(restored, { silent: true });
      am.splitLeaf('area-main', 'horizontal', 0.5);
      const ids = [];
      const walk = (n) => {
        if (!n) return;
        ids.push(n.id);
        if (n.type === 'split') { walk(n.a); walk(n.b); }
      };
      walk(am.root);
      const uniqueCount = new Set(ids).size;
      return { ok: uniqueCount === ids.length && ids.length === 5, ids, uniqueCount };
    })()`,
  },
  {
    id: 'M9',
    name: 'P1-03 (Codex) Agent waits for lazy Inspector tab readiness',
    file: 'js/agent/agent-ui.js',
    find: "        if (inspector?.openTabAndWait) {",
    replace: "        if (false && inspector?.openTabAndWait) {",
    probe: `(async () => {
      const insp = app.inspector;
      app.dockviewWorkspace.api?.getPanel('inspector')?.api?.setActive?.();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 80))));
      const cube = app.sceneManager.rootContainer.children.find(o => o.isMesh);
      if (cube) app.sceneManager.select(cube);
      document.querySelector('.prop-tab-btn[data-tab="object"]')?.click();
      await new Promise(r => setTimeout(r, 40));
      const origLoader = insp._tabLoaders.modifier;
      insp._loadedTabs.delete('modifier');
      insp._tabLoadPromises.delete('modifier');
      insp._tabLoaders.modifier = async () => {
        await new Promise(r => setTimeout(r, 380));
        return origLoader();
      };
      try {
        const t0 = performance.now();
        const res = await window.agent.ui.openPanel('inspector.modifier');
        const elapsed = Math.round(performance.now() - t0);
        const stillLoading = Boolean(document.querySelector('#inspector-panel .inspector-tab-loading'));
        const readyStatus = insp._readyState?.status;
        const hasModDom = Boolean(document.querySelector('#inspector-panel #btn-add-modifier, #inspector-panel .modifier-stack, #inspector-panel [data-modifier-type], #inspector-panel select'));
        return {
          ok: elapsed >= 320 && Boolean(res?.ok && res?.data?.readiness?.ok) && !stillLoading && readyStatus === 'ready' && hasModDom,
          elapsed,
          resOk: Boolean(res?.ok),
          readinessOk: Boolean(res?.data?.readiness?.ok),
          stillLoading,
          readyStatus,
          hasModDom,
        };
      } finally {
        insp._tabLoaders.modifier = origLoader;
      }
    })()`,
  },
];

function startMutatingServer() {
  let activeMutant = null;
  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const abs = path.resolve(ROOT, rel);
      if (!abs.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
      const ext = path.extname(abs).toLowerCase();
      let buf = await fs.readFile(abs);
      if (activeMutant && rel === activeMutant.file) {
        const text = buf.toString('utf8');
        if (!text.includes(activeMutant.find)) {
          throw new Error(`Mutant ${activeMutant.id} anchor missing in ${rel}`);
        }
        buf = Buffer.from(text.replace(activeMutant.find, activeMutant.replace), 'utf8');
      }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    } catch (err) {
      res.writeHead(404);
      res.end(String(err.message || 'Not Found'));
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        setMutant(m) { activeMutant = m; },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function bootPage(b, baseUrl) {
  await b.navigate(`${baseUrl}/index.html?workspace=layout&lang=en`, 900);
  await b.evalAsync(`(async () => {
    for (let i = 0; i < 180; i++) {
      if (window.app?._advancedLoaded && window.app.dockviewWorkspace?.isActive && window.app.areaManager && window.app.inspector && window.agent?.ui) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('App did not finish booting');
  })()`, 30000);
}

// Only the causal failure for each mutation counts. A missing field or a
// different failure (including a rejected Agent request) must fail the run.
const expectedFailure = {
  M1: r => r.connectedAfterRemove === false && r.sameCanvas === true,
  M2: r => r.fired === false,
  M3: r => r.suspended === false,
  M4: r => r.firstFailed && !r.retryOk && r.calls === 1 && r.retryErr === 'E_LOAD_FAILED',
  M5: r => r.modalActive === false,
  M6: r => r.ret === 'Ctrl+N',
  M7: r => r.hasSplit === false,
  M8: r => r.ids.length === 5 && r.uniqueCount < 5,
  M9: r => r.resOk && !r.readinessOk && r.stillLoading && r.readyStatus === 'loading',
};

async function main() {
  // Pre-verify all 9 anchors exist on disk verbatim before launching Chrome
  for (const m of MUTANTS) {
    const src = await fs.readFile(path.join(ROOT, m.file), 'utf8');
    assert.ok(src.includes(m.find), `Anchor missing for ${m.id} in ${m.file}`);
  }

  const srv = await startMutatingServer();
  let b;
  try {
    b = await launchStudioBrowser();
    await b.call('Network.enable');
    await b.call('Network.setCacheDisabled', { cacheDisabled: true });
    await b.call('Network.setBlockedURLs', { urls: ['https://*', 'wss://*'] });
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });

    // Phase 1: Clean baseline — ALL 9 probes MUST PASS
    srv.setMutant(null);
    await bootPage(b, srv.baseUrl);
    for (const m of MUTANTS) {
      const res = await b.evalAsync(m.probe, 20000);
      assert.equal(res?.ok, true, `Clean baseline FAILED for ${m.id} (${m.name}): ${JSON.stringify(res)}`);
      console.log(`BASELINE PASS [${m.id}] ${m.name}`, JSON.stringify(res));
    }

    // Phase 2: Inject 1 mutant at a time — require the expected failure for each mutant
    let killed = 0;
    for (const m of MUTANTS) {
      await releaseScene(b);
      srv.setMutant(m);
      await bootPage(b, srv.baseUrl);
      // A broken probe, timeout or page exception is a harness failure.
      const detail = await b.evalAsync(m.probe, 20000);
      assert.deepEqual(b.pageErrors, [], m.id);
      assert.equal(detail?.ok, false, `MUTANT SURVIVED [${m.id}] ${m.name}: ${JSON.stringify(detail)}`);
      assert.ok(expectedFailure[m.id](detail), 'Unexpected failure '+m.id+': '+JSON.stringify(detail));
      killed++;
      console.log(`KILLED [${m.id}] ${m.name}`, JSON.stringify(detail));
    }

    console.log(`ALL TRACK 5.3 MUTATIONS VERIFIED: ${killed}/${MUTANTS.length} KILLED`);
  } finally {
    await b?.close?.();
    await srv.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

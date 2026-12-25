/**
 * Track 5.3 Wave 4 Verification:
 * Specialized Editors Lifecycle, Dockview Float/Resize, BSP Reparenting & Daylight Theme Parity
 * Run: node tests/test_track53_editors_lifecycle.mjs [dist|dev]
 */
import assert from 'node:assert/strict';
import { launchStudioBrowser } from './helpers/track53-browser.mjs';
import { servePython } from './helpers/track50-runtime.mjs';

const MODE = process.argv[2] === 'dev' ? 'dev' : 'dist';

async function main() {
  const srv = await servePython(MODE === 'dist' ? 'dist' : '.');
  let b;
  const errors = [];
  try {
    b = await launchStudioBrowser();
    await b.call('Network.enable');
    await b.call('Network.setBlockedURLs', { urls: ['https://*', 'wss://*'] });
    await b.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
    await b.navigate(`${srv.baseUrl}/index.html?workspace=layout&lang=en`, 900);
    const evalJs = (expr) => b.evalAsync(expr, 30000);

    await evalJs(`(async () => {
      window.__w4Errors = [];
      window.addEventListener('error', (e) => window.__w4Errors.push(e.message || 'error'));
      window.addEventListener('unhandledrejection', (e) => window.__w4Errors.push(String(e.reason || 'rejection')));
      for (let i = 0; i < 160; i++) {
        if (window.app?._advancedLoaded && window.app.dockviewWorkspace?.isActive && window.app.areaManager) return true;
        await new Promise(r => setTimeout(r, 100));
      }
      throw new Error('App did not finish booting');
    })()`);

    // 1. Open every specialized dock tab and verify lifecycle hooks + zero runtime <style> for code-editor
    const tabsRes = await evalJs(`(async () => {
      const clickTab = async (pane) => {
        const btn = document.querySelector('.dock-tab[data-pane="' + pane + '"]');
        if (!btn) throw new Error('Missing dock tab ' + pane);
        btn.click();
        await new Promise(r => setTimeout(r, 140));
      };
      const panes = [
        'dock-timeline',
        'dock-graph-editor',
        'dock-uv-editor',
        'dock-shader-editor',
        'dock-scripting',
        'dock-materials',
        'dock-pose',
        'dock-physics',
        'dock-asset-browser',
        'dock-mocap',
      ];
      for (const p of panes) await clickTab(p);
      await window.app.ensureShaderEditor?.();
      await new Promise(r => setTimeout(r, 140));

      const scriptPanel = document.querySelector('.blender-script-panel');
      return {
        hasRuntimeScriptStyle: Boolean(document.getElementById('blender-scripting-styles')),
        scriptDisplay: scriptPanel ? getComputedStyle(scriptPanel).display : null,
        hooks: {
          timeline: typeof app.timelineUI?.onShow === 'function' && typeof app.timelineUI?.dispose === 'function' && Boolean(app.timelineUI?._resizeObserver),
          graph: typeof app.graphEditor?.onShow === 'function' && typeof app.graphEditor?.dispose === 'function' && Boolean(app.graphEditor?._resizeObserver),
          uv: typeof app.uvEditor?.onShow === 'function' && typeof app.uvEditor?.dispose === 'function' && Boolean(app.uvEditor?._resizeObserver),
          shader: typeof app.shaderEditor?.onShow === 'function' && typeof app.shaderEditor?.dispose === 'function' && Boolean(app.shaderEditor?._resizeObserver),
          code: typeof app.codeEditor?.onShow === 'function' && typeof app.codeEditor?.dispose === 'function',
          materialShelf: typeof app.materialShelf?.onShow === 'function' && typeof app.materialShelf?.dispose === 'function',
          physics: typeof app.physicsPanel?.onShow === 'function' && typeof app.physicsPanel?.dispose === 'function',
          assetBrowser: typeof app.assetBrowser?.onShow === 'function' && typeof app.assetBrowser?.dispose === 'function',
          mocap: typeof app.mocapUI?.onShow === 'function' && typeof app.mocapUI?.dispose === 'function',
        },
      };
    })()`);

    assert.equal(tabsRes.hasRuntimeScriptStyle, false, 'Scripting must NOT inject runtime <style id="blender-scripting-styles">');
    assert.equal(tabsRes.scriptDisplay, 'flex', 'Scripting panel must get static flex styles from blender-theme.css');
    for (const [name, ok] of Object.entries(tabsRes.hooks)) {
      assert.equal(ok, true, `Editor ${name} missing expected lifecycle hooks/ResizeObserver`);
    }

    // 2. Float & resize #bottom-dock via Dockview and verify Graph Editor canvas dynamically resizes
    const floatRes = await evalJs(`(async () => {
      const waitFrames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))));
      document.querySelector('.dock-tab[data-pane="dock-graph-editor"]').click();
      await waitFrames();
      const beforeW = app.graphEditor.width;
      const beforeH = app.graphEditor.height;
      app.dockviewWorkspace.floatPanel('bottom-dock', { x: 80, y: 80, width: 520, height: 390 });
      await waitFrames();
      const floatW = app.graphEditor.width;
      const floatH = app.graphEditor.height;
      app.dockviewWorkspace.dockPanelBack('bottom-dock');
      await waitFrames();
      const dockedW = app.graphEditor.width;
      return { beforeW, beforeH, floatW, floatH, dockedW };
    })()`);

    assert.ok(floatRes.beforeW > 200, `Expected docked Graph width > 200, got ${floatRes.beforeW}`);
    assert.ok(floatRes.floatW > 200 && floatRes.floatW < floatRes.beforeW, `Expected floated Graph width < docked (${floatRes.floatW} vs ${floatRes.beforeW})`);
    assert.ok(floatRes.floatH > 150 && Math.abs(floatRes.floatH - floatRes.beforeH) > 40, `Expected floated Graph height to resize cleanly (${floatRes.floatH} vs ${floatRes.beforeH})`);
    assert.ok(floatRes.dockedW > floatRes.floatW, `Expected re-docked Graph width > floated (${floatRes.dockedW} vs ${floatRes.floatW})`);

    // 3. Reparent Graph Editor & Shader Node Editor into BSP split area and dock back cleanly
    const bspRes = await evalJs(`(async () => {
      const waitFrames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))));
      const am = app.areaManager;
      const initialLeaf = am.activeLeafId;
      const splitLeaf = am.splitLeaf(initialLeaf, 'horizontal', 0.55)?.id;
      am.setLeafEditorType(splitLeaf, 'graph-editor');
      await waitFrames();
      const mountedGraph = Boolean(document.querySelector('[data-mounted-editor="graph-editor"] #graph-editor'));
      const graphW = app.graphEditor.width;

      am.setLeafEditorType(splitLeaf, 'shader-editor');
      await waitFrames();
      const mountedShader = Boolean(document.querySelector('[data-mounted-editor="shader-editor"] #shader-node-editor'));
      const restoredGraphHome = Boolean(document.querySelector('#dock-graph-editor #graph-editor'));

      am.setLeafEditorType(splitLeaf, 'viewport3d');
      await waitFrames();
      const restoredShaderHome = Boolean(document.querySelector('#dock-shader-editor #shader-node-editor'));
      am.closeLeaf(splitLeaf);
      await waitFrames();
      return { mountedGraph, graphW, mountedShader, restoredGraphHome, restoredShaderHome };
    })()`);

    assert.equal(bspRes.mountedGraph, true, 'Graph Editor must mount into BSP split leaf');
    assert.ok(bspRes.graphW > 120, `Graph Editor in BSP leaf must size canvas (${bspRes.graphW})`);
    assert.equal(bspRes.mountedShader, true, 'Shader Editor must mount into BSP split leaf');
    assert.equal(bspRes.restoredGraphHome, true, 'Graph Editor must return to #dock-graph-editor home');
    assert.equal(bspRes.restoredShaderHome, true, 'Shader Editor must return to #dock-shader-editor home');

    // 4. Verify daylight-studio light theme parity across specialized editors (luminance > 0.55)
    const themeRes = await evalJs(`(async () => {
      const lum = (rgb) => {
        const m = String(rgb || '').match(/\\d+/g);
        if (!m || m.length < 3) return -1;
        return (0.2126 * Number(m[0]) + 0.7152 * Number(m[1]) + 0.0722 * Number(m[2])) / 255;
      };
      app.userPreferences.update({ theme: 'daylight-studio' });
      await new Promise(r => setTimeout(r, 160));
      const checkBg = async (pane, sel) => {
        document.querySelector('.dock-tab[data-pane="' + pane + '"]').click();
        await new Promise(r => setTimeout(r, 100));
        const el = document.querySelector(sel);
        const bg = el ? getComputedStyle(el).backgroundColor : '';
        return { bg, l: lum(bg) };
      };
      const out = {
        graph: await checkBg('dock-graph-editor', '#graph-editor'),
        script: await checkBg('dock-scripting', '.blender-script-panel'),
        shader: await checkBg('dock-shader-editor', '#shader-node-editor'),
        assets: await checkBg('dock-asset-browser', '#asset-browser-root'),
        assetLocalBtn: document.querySelector('#ab-local-btn')?.textContent?.trim() || '',
        w4Errors: window.__w4Errors || [],
      };
      app.userPreferences.update({ theme: 'dark-pro' });
      await new Promise(r => setTimeout(r, 80));
      return out;
    })()`);

    for (const [k, v] of Object.entries({ graph: themeRes.graph, script: themeRes.script, shader: themeRes.shader, assets: themeRes.assets })) {
      assert.ok(v.l > 0.55, `Expected daylight-studio light bg for ${k}, got ${v.bg} (lum=${v.l.toFixed(2)})`);
    }
    assert.ok(!themeRes.assetLocalBtn.includes('Thư mục'), `Expected EN default label on #ab-local-btn, got ${themeRes.assetLocalBtn}`);
    errors.push(...(themeRes.w4Errors || []));
    assert.equal(errors.length, 0, `Unexpected runtime errors: ${errors.join('; ')}`);

    console.log(`PASS [test_track53_editors_lifecycle ${MODE}]`, JSON.stringify({
      floatRes,
      bspRes,
      lightLums: {
        graph: +themeRes.graph.l.toFixed(2),
        script: +themeRes.script.l.toFixed(2),
        shader: +themeRes.shader.l.toFixed(2),
        assets: +themeRes.assets.l.toFixed(2),
      },
    }));
  } finally {
    await b?.close?.();
    await srv.close?.();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

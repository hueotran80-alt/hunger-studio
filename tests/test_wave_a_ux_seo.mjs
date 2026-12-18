/**
 * Wave A Verification Gate:
 *  - Pose & Rigging Dance Trend/TikTok removal + Anti-AI / Zero-Emoji Governance
 *  - Mathematical WCAG 2.1 AA/AAA Contrast Audit across all 4 Themes
 *  - UserPreferencesStore, Navigation Personas, Custom Shortcuts, Workspace Save, Pinning
 *  - Icons, PreferencesDialog, CommandPaletteUI, and i18n EN/VI coverage
 *  - Technical & Semantic SEO (`https://hunger.id.vn`), robots.txt, sitemap.xml, manifest.webmanifest, 1200x630 PNG
 *  - Cloudflare Worker Dynamic Canonical / OpenGraph / Embed Indexing headers
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../cloudflare/worker.js';
import {
  THEME_IDS,
  DENSITY_IDS,
  NAV_PRESET_IDS,
  DEFAULT_KEYBINDINGS,
  UserPreferencesStore,
} from '../js/core/user-preferences.js';
import { iconSvg, poseGlyphSvg } from '../js/ui/icons.js';
import { CommandPaletteUI } from '../js/ui/command-palette.js';
import { getLang, setLang, t } from '../js/core/i18n.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}\n     ${err?.stack || err}`);
  }
}

function hexToRgb(hex) {
  const clean = hex.trim().replace(/^#/, '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean;
  const n = Number.parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function parseCssVarMap(cssBlock) {
  const vars = {};
  for (const m of cssBlock.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\b/g)) {
    vars[m[1]] = m[2];
  }
  return vars;
}

console.log('\nWave A (Personalized UX/UI, Anti-AI Design, Pose Cleanup & SEO) suite');

await test('1. Pose & Rigging Dance Trend/TikTok removed cleanly and zero UI emojis exist in governed modules', () => {
  const poseSrc = read('js/ui/pose-shelf.js');
  assert.ok(!poseSrc.includes('btn-shelf-dance-trend'), 'btn-shelf-dance-trend must be deleted');
  assert.ok(!poseSrc.includes('danceTrendEngine'), 'danceTrendEngine dead code must be deleted');
  assert.ok(!/tiktok|dance\s*trend/i.test(poseSrc), 'pose-shelf.js must not reference TikTok or Dance Trend');

  const rigSrc = read('js/animation/rig-system.js');
  const start = rigSrc.indexOf('getPosePresets()');
  const end = rigSrc.indexOf('static cleanBoneName(', start);
  assert.ok(start !== -1 && end > start, 'getPosePresets block located');
  const presetSlice = rigSrc.slice(start, end);

  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  for (const [label, text] of [
    ['pose-shelf.js', poseSrc],
    ['rig-system.js getPosePresets', presetSlice],
    ['icons.js', read('js/ui/icons.js')],
    ['preferences-dialog.js', read('js/ui/preferences-dialog.js')],
    ['command-palette.js', read('js/ui/command-palette.js')],
  ]) {
    const match = text.match(emojiRe);
    assert.equal(match, null, `${label} must contain zero Unicode emojis (found: ${match?.[0]})`);
  }

  const indexHtml = read('index.html');
  assert.ok(!indexHtml.includes('dock-tab-badge'), 'Redundant rainbow .dock-tab-badge pills must be removed');
  assert.ok(!indexHtml.includes('#bc8cff'), 'AI-purple #bc8cff must be removed from index.html');
  assert.ok(!indexHtml.includes('TikTok'), 'index.html must not contain TikTok label');
});

await test('2. Icons helper generates valid monochrome SVGs for toolbar/UI and all 17 poses', () => {
  for (const iconName of [
    'settings', 'search', 'command', 'pin', 'pinOff',
    'sidebarLeft', 'sidebarRight', 'keyboard', 'mouse', 'trackpad',
    'plus', 'check', 'close', 'download', 'upload', 'reset', 'sliders',
  ]) {
    const svg = iconSvg(iconName);
    assert.ok(svg.startsWith('<svg ') && svg.includes('stroke-width='), `iconSvg(${iconName}) invalid`);
  }
  for (const poseId of [
    't_pose', 'idle_natural', 'a_pose', 'sitting_chair', 'meditation_cross',
    'combat_guard', 'boxing_stance', 'military_salute', 'prayer_pose', 'hero_victory',
    'flying_kick', 'hero_landing', 'sprint_run', 'walking_stride', 'sneak_crouch',
    'thinking_pose', 'wave_hello', 'unknown_fallback',
  ]) {
    const glyph = poseGlyphSvg(poseId);
    assert.ok(glyph.startsWith('<svg ') && glyph.includes('</svg>'), `poseGlyphSvg(${poseId}) invalid`);
  }
});

await test('3. All 4 themes in css/design-tokens.css satisfy WCAG 2.1 AA (>=4.5:1; AAA >=7:1 on obsidian)', () => {
  const css = read('css/design-tokens.css');
  const blocks = [
    ['studio-graphite', /html\[data-theme="studio-graphite"\]\s*\{([\s\S]*?)\}/],
    ['blender-classic', /html\[data-theme="blender-classic"\]\s*\{([\s\S]*?)\}/],
    ['obsidian-high-contrast', /html\[data-theme="obsidian-high-contrast"\]\s*\{([\s\S]*?)\}/],
    ['daylight-studio', /html\[data-theme="daylight-studio"\]\s*\{([\s\S]*?)\}/],
  ];

  for (const [themeId, re] of blocks) {
    const m = css.match(re);
    assert.ok(m, `Missing theme block for ${themeId}`);
    const vars = parseCssVarMap(m[1]);
    const minRatio = themeId === 'obsidian-high-contrast' ? 7.0 : 4.5;
    for (const fgKey of ['--text-primary', '--text-secondary', '--text-muted']) {
      for (const bgKey of ['--surface-0', '--surface-1', '--surface-2']) {
        const ratio = contrastRatio(vars[fgKey], vars[bgKey]);
        assert.ok(
          ratio >= minRatio,
          `${themeId} ${fgKey} (${vars[fgKey]}) on ${bgKey} (${vars[bgKey]}) contrast ${ratio.toFixed(2)} < ${minRatio}`
        );
      }
    }
  }
});

await test('4. UserPreferencesStore handles themes, personas, clamping, shortcuts, pinning, workspaces & JSON round-trip', () => {
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  const store = new UserPreferencesStore({ storage: fakeStorage });

  assert.deepEqual([...THEME_IDS], ['studio-graphite', 'blender-classic', 'obsidian-high-contrast', 'daylight-studio']);
  assert.deepEqual([...DENSITY_IDS], ['compact', 'comfortable', 'spacious']);
  assert.deepEqual([...NAV_PRESET_IDS], ['blender-pro', 'industry-standard', 'laptop-trackpad', 'creator-simple']);

  // Clamping & DOM attribute defaults
  store.update({ theme: 'daylight-studio', density: 'spacious', uiScale: 2.5, sidebarSide: 'left', navigationPreset: 'laptop-trackpad' });
  assert.equal(store.get('uiScale'), 1.35);
  assert.equal(store.get('sidebarSide'), 'left');
  assert.equal(store.get('navigationPreset'), 'laptop-trackpad');

  // Shortcut conflicts & rebinding
  const conflict = store.checkKeybindingConflict('move', DEFAULT_KEYBINDINGS.rotate);
  assert.equal(conflict?.conflictActionId, 'rotate');
  store.setKeybinding('focus', 'Alt+F');
  assert.equal(store.getEffectiveKeybinding('focus'), 'Alt+F');
  store.resetKeybinding('focus');
  assert.equal(store.getEffectiveKeybinding('focus'), DEFAULT_KEYBINDINGS.focus);

  // Pinning & Command Frequency & Custom Workspace
  assert.equal(store.togglePinnedProperty('transform.location'), true);
  assert.equal(store.isPropertyPinned('transform.location'), true);
  store.recordCommandUse('cmd.exportGlb');
  store.recordCommandUse('cmd.exportGlb');
  const ws = store.saveCustomWorkspace({ name: 'Sculpt Left', baseWorkspace: 'modeling', sidebarSide: 'left', panelRatios: { sidebarVw: 26, dockDvh: 22 } });
  assert.ok(ws.id);

  // Export & Import into fresh instance
  const exported = store.exportJSON();
  const mem2 = new Map();
  const store2 = new UserPreferencesStore({
    storage: {
      getItem: (k) => (mem2.has(k) ? mem2.get(k) : null),
      setItem: (k, v) => mem2.set(k, String(v)),
      removeItem: (k) => mem2.delete(k),
    },
  });
  store2.importJSON(exported);
  assert.equal(store2.get('theme'), 'daylight-studio');
  assert.equal(store2.get('sidebarSide'), 'left');
  assert.equal(store2.isPropertyPinned('transform.location'), true);
  assert.equal(store2.get('savedWorkspaces')[0].name, 'Sculpt Left');
  assert.equal(store2.get('commandFrequency')['cmd.exportGlb'], 2);

  store2.deleteCustomWorkspace(ws.id);
  assert.equal(store2.get('savedWorkspaces').length, 0);
});

await test('5. CommandPaletteUI ranks frequent personal commands higher & i18n translates Wave A strings', () => {
  const mem = new Map();
  const store = new UserPreferencesStore({
    storage: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    },
  });
  store.recordCommandUse('cmd.z');
  store.recordCommandUse('cmd.z');
  store.recordCommandUse('cmd.z');
  const palette = new CommandPaletteUI({ userPreferences: store });
  palette.registerCommands([
    { id: 'cmd.a', labelEn: 'Mesh Export Alpha', labelVi: 'Xuat Alpha', category: 'Export', run() {} },
    { id: 'cmd.z', labelEn: 'Mesh Export Zeta', labelVi: 'Xuat Zeta', category: 'Export', run() {} },
  ]);
  const ranked = palette._computeFilteredCommands('Export');
  assert.equal(ranked[0].id, 'cmd.z', 'Frequently used command should outrank lexicographic earlier match');

  const prevLang = getLang();
  setLang('vi');
  assert.ok(t('prefs.title').length > 3 && t('prefs.title') !== 'prefs.title');
  assert.ok(t('nav.laptop-trackpad.label').length > 3);
  setLang(prevLang);
});

await test('6. CSS Layout Preservation, Fluid Tokens & Canonical DOM Contracts remain intact', () => {
  const css = read('css/blender-theme.css');
  assert.ok(css.includes("@import url('./design-tokens.css')"), 'blender-theme.css must import design-tokens.css');
  assert.ok(css.includes('100dvh'), 'Root container must use fluid 100dvh');
  assert.ok(css.includes('clamp('), 'Layout metrics must use fluid clamp()');
  assert.ok(css.includes('tabular-nums'), 'Numeric counters must use tabular-nums');
  assert.ok(css.includes('body[data-sidebar-side="left"]'), 'Left sidebar swap CSS must exist');
  assert.ok(css.includes('@media (max-width: 860px)'), 'Tablet/mobile drawer media query must exist');

  // Preserve character-suite.html & round3 checks
  const idx = css.indexOf('@media (max-width: 1400px)');
  assert.ok(idx !== -1, 'Literal @media (max-width: 1400px) block preserved');
  const block1400 = css.slice(idx, idx + 900);
  assert.ok(block1400.includes('.viewport-header') && /flex-wrap:\s*wrap/.test(block1400), '1400px wrap contract preserved');

  const idxHtml = read('index.html');
  assert.ok(idxHtml.includes('data-canonical-dom="1"'), 'Canonical DOM markers preserved');
  assert.ok(idxHtml.includes('id="btn-vp-select"') && idxHtml.includes('id="btn-vp-view"') && idxHtml.includes('id="btn-vp-add"'));
  assert.ok(idxHtml.includes('id="btn-focus-object"'), 'Focus button preserved');
});

await test('7. Static & In-Code SEO artifacts (https://hunger.id.vn) are complete and valid', () => {
  for (const page of ['index.html', 'motion.html']) {
    const html = read(page);
    assert.ok(!/http-equiv="Cache-Control"/i.test(html), `${page} must not embed Cache-Control meta tag`);
    assert.ok(/<meta\s+name="description"\s+content="[^"]{40,}"/i.test(html), `${page} needs rich meta description`);
    assert.ok(/<link\s+rel="canonical"\s+href="https:\/\/hunger\.id\.vn/i.test(html), `${page} needs hunger.id.vn canonical`);
    assert.ok(html.includes('hreflang="en"') && html.includes('hreflang="vi"') && html.includes('hreflang="x-default"'), `${page} needs hreflang links`);
    assert.ok(html.includes('property="og:title"') && html.includes('property="og:image"') && html.includes('hunger-og-1200x630.png'), `${page} needs OpenGraph image`);
    assert.ok(html.includes('name="twitter:card"') && html.includes('rel="manifest"'), `${page} needs Twitter Card & manifest`);

    const ldMatches = [...html.matchAll(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/gi)];
    assert.ok(ldMatches.length >= 1, `${page} needs JSON-LD`);
    for (const m of ldMatches) {
      assert.doesNotThrow(() => JSON.parse(m[1]), `${page} JSON-LD must parse cleanly`);
    }
  }

  const robots = read('robots.txt');
  assert.ok(robots.includes('Disallow: /api/') && robots.includes('Sitemap: https://hunger.id.vn/sitemap.xml'));

  const sitemap = read('sitemap.xml');
  assert.ok(sitemap.includes('https://hunger.id.vn/') && sitemap.includes('https://hunger.id.vn/motion') && sitemap.includes('hreflang="vi"'));

  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.name, 'Hunger 3D Studio');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);

  const ogPng = fs.readFileSync(path.join(ROOT, 'assets/brand/hunger-og-1200x630.png'));
  assert.equal(ogPng.readUInt32BE(0), 0x89504e47, 'OG image must be PNG');
  assert.equal(ogPng.readUInt32BE(16), 1200, 'OG width must be 1200');
  assert.equal(ogPng.readUInt32BE(20), 630, 'OG height must be 630');
});

await test('8. Cloudflare Edge Worker handles SEO canonical rewrite, MIME types & dynamic embed OpenGraph safely', async () => {
  const indexSource = read('index.html');
  const fakeEnv = {
    ASSETS: {
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/' || u.pathname === '/index.html') {
          return new Response(indexSource, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
        if (u.pathname === '/embed.html') {
          return new Response('<!doctype html><html><head><title>Embed</title><meta name="robots" content="noindex,nofollow"></head><body></body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        if (u.pathname === '/robots.txt') {
          return new Response(read('robots.txt'), { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }
        if (u.pathname === '/sitemap.xml') {
          return new Response(read('sitemap.xml'), { status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
        }
        if (u.pathname === '/manifest.webmanifest') {
          return new Response(read('manifest.webmanifest'), { status: 200, headers: { 'Content-Type': 'application/manifest+json; charset=utf-8' } });
        }
        return new Response('Not Found', { status: 404 });
      },
    },
  };

  // Staging host dynamically rewrites canonical/og:image unless PUBLIC_SITE_ORIGIN pins hunger.id.vn
  const stagingHtml = await (await worker.fetch(new Request('https://staging.hunger.workers.dev/'), fakeEnv)).text();
  assert.ok(stagingHtml.includes('href="https://staging.hunger.workers.dev/"'), 'Staging host gets staging canonical');

  const prodEnv = { ...fakeEnv, PUBLIC_SITE_ORIGIN: 'https://hunger.id.vn' };
  const pinnedHtml = await (await worker.fetch(new Request('https://staging.hunger.workers.dev/'), prodEnv)).text();
  assert.ok(pinnedHtml.includes('href="https://hunger.id.vn/"'), 'PUBLIC_SITE_ORIGIN pins canonical to hunger.id.vn');

  // Public ?glb= share gets escaped OpenGraph preview card
  const embedShare = await worker.fetch(new Request('https://hunger.id.vn/embed.html?glb=/models/Mannequin_CC0.glb&title=Hero%20%22Mech%22'), prodEnv);
  assert.equal(embedShare.headers.get('x-robots-tag'), null);
  const embedBody = await embedShare.text();
  assert.ok(embedBody.includes('property="og:title"') && embedBody.includes('Hero &quot;Mech&quot;') && embedBody.includes('hunger-og-1200x630.png'));
  assert.ok(!embedBody.includes('noindex,nofollow'));

  // Raw #z= / empty embed stays noindex
  const embedPrivate = await worker.fetch(new Request('https://hunger.id.vn/embed.html'), prodEnv);
  assert.equal(embedPrivate.headers.get('x-robots-tag'), 'noindex, nofollow');

  const manifestRes = await worker.fetch(new Request('https://hunger.id.vn/manifest.webmanifest'), prodEnv);
  assert.ok((manifestRes.headers.get('content-type') || '').includes('application/manifest+json'));
});

console.log(`\nWave A UX/UI & SEO suite: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

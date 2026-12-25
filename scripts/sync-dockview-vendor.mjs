/**
 * Syncs vendored dockview-core (MIT) ESM bundle, LICENSE, and extracted static CSS
 * from node_modules/dockview-core so both Vite builds and static Python dev server
 * share the exact same pinned MIT version without runtime <style> injection.
 *
 * Run: node scripts/sync-dockview-vendor.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'node_modules', 'dockview-core');
const OUT_VENDOR = path.join(ROOT, 'vendor', 'dockview-core');
const OUT_CSS = path.join(ROOT, 'css', 'vendor-dockview.css');

if (!fs.existsSync(SRC)) {
  throw new Error('node_modules/dockview-core not installed. Run npm install first.');
}

fs.mkdirSync(OUT_VENDOR, { recursive: true });
fs.copyFileSync(path.join(SRC, 'dist', 'package', 'main.esm.min.mjs'), path.join(OUT_VENDOR, 'dockview-core.esm.js'));
fs.copyFileSync(path.join(SRC, 'LICENCE.md'), path.join(OUT_VENDOR, 'LICENSE'));

// Extract static CSS embedded in dockview-core.js (avoids runtime <style> injection).
const rawBundle = fs.readFileSync(path.join(SRC, 'dist', 'dockview-core.js'), 'utf8');
const cssMatch = rawBundle.match(/s\.textContent\s*=\s*("(?:\.dv-drop-target-container(?:[^"\\]|\\.)*)")\s*;/);
if (!cssMatch) {
  throw new Error('Could not extract dockview-core CSS string from dist/dockview-core.js');
}
const cssText = JSON.parse(cssMatch[1]);
const pkg = JSON.parse(fs.readFileSync(path.join(SRC, 'package.json'), 'utf8'));
const header = `/* Extracted verbatim from dockview-core@${pkg.version} (${pkg.license} License) via scripts/sync-dockview-vendor.mjs */\n`;
fs.writeFileSync(OUT_CSS, header + cssText.trim() + '\n', 'utf8');

console.log(`Synced dockview-core@${pkg.version}: ESM=${fs.statSync(path.join(OUT_VENDOR, 'dockview-core.esm.js')).size} B, CSS=${fs.statSync(OUT_CSS).size} B`);

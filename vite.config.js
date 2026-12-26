/**
 * ADDITIVE production build for Web Blender Studio.
 *
 * - Dev flow is unchanged: `python server.py` (:8080) + the import maps in
 *   index.html / embed.html keep working. This config is only used by
 *   `npm run build` / `npm run preview`.
 * - No file under js/, vendor/, css/, tests/ or the HTML sources is modified.
 *   The two HTML import maps are stripped IN MEMORY for the build only,
 *   because every bare specifier is replicated below as resolve.alias.
 * - Rapier: vendor/rapier/rapier.mjs is the WASM-compat bundle (base64 WASM
 *   embedded, init() decodes it inline — no external .wasm fetch), so it is
 *   bundled as a lazy chunk via the dynamic import in rapier-loader.js.
 * - Runtime assets (models/, vendor/mediapipe WASM, draco decoder, worker
 *   vendor fetches) are copied verbatim into dist/ by copyRuntimeAssets.
 */
import { defineConfig } from 'vite';
import { cloudflare } from '@cloudflare/vite-plugin';
import path from 'node:path';
import { runtimeFiles } from './assets/runtime-policy.mjs';
import fs from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const vendor = (p) => path.resolve(root, 'vendor', p);

/**
 * Build-only rewrite of the ONE unanalyzable dynamic import in the codebase:
 *   js/exporters/export-import.js -> import(`three/addons/${subpath}`)
 * Rollup cannot bundle template-literal imports; left as-is it would need the
 * import map at runtime (and load a SECOND three instance from vendor/CDN).
 * We replace it in memory with static imports of every subpath actually used
 * by _loadAddon() call sites. Unknown subpaths still fall through to the
 * existing CDN fallback (the thrown error is caught by _loadAddon).
 */
const ADDON_SUBPATHS = [
  'exporters/GLTFExporter.js',
  'exporters/PLYExporter.js',
  'loaders/GLTFLoader.js',
  'loaders/DRACOLoader.js',
  'loaders/FBXLoader.js',
  'loaders/OBJLoader.js',
  'loaders/STLLoader.js',
  'loaders/PLYLoader.js',
  // NOTE: loaders/ColladaLoader.js is NOT vendored; it intentionally falls
  // through to the existing CDN fallback, exactly like the dev flow.
];

function bundleDynamicAddons() {
  const needle = 'return await import(`three/addons/${subpath}`);';
  const map =
    'const __VITE_BUNDLED_ADDONS__ = {\n' +
    ADDON_SUBPATHS.map(
      (s) => `  ${JSON.stringify(s)}: () => import(${JSON.stringify('three/addons/' + s)}),`
    ).join('\n') +
    '\n};\n';
  return {
    name: 'bundle-dynamic-addons',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\?.*$/, '');
      if (!file.endsWith('js/exporters/export-import.js')) return null;
      if (!code.includes(needle)) {
        this.error('export-import.js: expected dynamic addon import not found — review bundleDynamicAddons()');
      }
      let replaced = code.replace(
        needle,
        'const __addon = __VITE_BUNDLED_ADDONS__[subpath];' +
        ' if (__addon) return await __addon();' +
        " throw new Error('Addon not bundled: ' + subpath);"
      );
      // Keep the CDN fallbacks as runtime imports ( URLs with variables).
      replaced = replaced
        .replace('import(`https://cdn.jsdelivr.net/', 'import(/* @vite-ignore */ `https://cdn.jsdelivr.net/')
        .replace('import(`https://esm.sh/', 'import(/* @vite-ignore */ `https://esm.sh/');
      return { code: map + replaced, map: null };
    },
  };
}

/**
 * Build-only rewrite of js/core/geometry-worker.js so Rollup bundles MeshBVH,
 * three-bvh-csg and modifiers.js directly into the ES module worker chunk
 * (single unified THREE instance, zero runtime fetch/Blob URLs in dist/).
 * Dev mode (`python server.py`) continues using the in-memory rewrite untouched.
 */
function bundleGeometryWorker() {
  const startMarker = "const threeURL = new URL('../../vendor/three/three.module.js', import.meta.url).href;";
  const endMarker = '  return { MeshBVH, ...csg, modifiers, manifoldAdapter, opensubdivAdapter, meshoptAdapter, xatlasAdapter };\n})();';
  return {
    name: 'bundle-geometry-worker',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\?.*$/, '').replace(/\\/g, '/');
      if (!file.endsWith('js/core/geometry-worker.js')) return null;
      const normalized = code.replace(/\r\n/g, '\n');
      const sIdx = normalized.indexOf(startMarker);
      const eIdx = normalized.indexOf(endMarker);
      if (sIdx === -1 || eIdx === -1) {
        this.error('geometry-worker.js: expected bootstrap markers not found — review bundleGeometryWorker()');
      }
      const replacement = [
        "import { MeshBVH as __MeshBVH } from 'three-mesh-bvh';",
        "import * as __csg from 'three-bvh-csg';",
        "import * as __modifiers from './modifiers.js';",
        "import * as __manifoldAdapter from './geometry/manifold-adapter.js';",
        "import * as __opensubdivAdapter from './geometry/opensubdiv-adapter.js';",
        "import * as __meshoptAdapter from './geometry/meshopt-adapter.js';",
        "import * as __xatlasAdapter from './geometry/xatlas-adapter.js';",
        'const ready = (async () => {',
        '  await Promise.allSettled([',
        '    __manifoldAdapter.initManifold(),',
        '    __opensubdivAdapter.initOpenSubdiv(),',
        '    __meshoptAdapter.initMeshopt(),',
        '    __xatlasAdapter.initXatlas(),',
        '  ]);',
        '  return { MeshBVH: __MeshBVH, ...__csg, modifiers: __modifiers, manifoldAdapter: __manifoldAdapter, opensubdivAdapter: __opensubdivAdapter, meshoptAdapter: __meshoptAdapter, xatlasAdapter: __xatlasAdapter };',
        '})();',
      ].join('\n');
      const next = normalized.slice(0, sIdx) + replacement + normalized.slice(eIdx + endMarker.length);
      return { code: next, map: null };
    },
  };
}

/** Strip the inline import maps from the BUILT html only (sources untouched). */
function stripImportMaps() {
  return {
    name: 'strip-import-maps',
    apply: 'build',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        return html.replace(/<script type="importmap">[\s\S]*?<\/script>\s*/g, '');
      },
    },
  };
}

const POLICY_PATH = path.resolve(root, 'assets/asset-ship-policy.json');
/** Recursive copy with per-name / per-relative-path / prefix exclusions. Returns stats. */
function copyTreeFiltered(srcDir, destDir, { excludeDirs = [], excludeFiles = [], excludePrefixes = [] } = {}) {
  const alwaysExcludeFiles = new Set(['.DS_Store', 'Thumbs.db', ...excludeFiles]);
  const skipped = [];
  let copied = 0;
  let bytes = 0;
  const walk = (from, to, rel) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (excludeDirs.includes(relPath)) {
          skipped.push(relPath);
          continue;
        }
        walk(path.join(from, entry.name), path.join(to, entry.name), relPath);
      } else if (
        alwaysExcludeFiles.has(entry.name) ||
        alwaysExcludeFiles.has(relPath) ||
        excludePrefixes.some((prefix) => entry.name.startsWith(prefix))
      ) {
        skipped.push(relPath);
      } else {
        fs.mkdirSync(to, { recursive: true });
        const destFile = path.join(to, entry.name);
        fs.copyFileSync(path.join(from, entry.name), destFile);
        copied += 1;
        bytes += fs.statSync(destFile).size;
      }
    }
  };
  walk(srcDir, destDir, '');
  return { copied, bytes, skipped };
}

const mb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/**
 * Copy runtime-resolved assets into dist/, preserving their URL paths:
 *  - vendor/  (mediapipe WASM + vision_bundle.mjs imported at runtime via
 *              '/vendor/mediapipe/vision_bundle.mjs'; draco decoder at
 *              './vendor/three/addons/libs/draco/gltf/'; geometry-worker
 *              fetches vendor bvh/csg sources relative to the page root)
 *  - models/  (GLB characters, pose_landmarker_full.task, videos, textures —
 *              loaded via '/models/...' and 'models/...' at runtime)
 *  - assets/  (only the Studio library entries allowed by
 *              assets/asset-ship-policy.json, so the public bundle stays
 *              deployable; the source assets are never deleted)
 *
 * The Studio catalog written to dist/ is filtered to the assets that actually
 * shipped, so the Asset Library never lists a file the host cannot serve.
 * STUDIO_SHIP_ALL=1 ships every asset (self-host / LAN use).
 */
function shipRuntimeAssets() {
  let outDir = path.resolve(root, 'dist');
  return {
    name: 'ship-runtime-assets',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      // When building with @cloudflare/vite-plugin, only ship client static assets once for the client environment.
      if (this.environment?.name && this.environment.name !== 'client') return;
      const shipAll = process.env.STUDIO_SHIP_ALL === '1';
      const r2Cdn = process.env.STUDIO_R2_CDN === '1';
      if (shipAll && (r2Cdn || process.env.CI)) throw Error('STUDIO_SHIP_ALL is local-only');
      const policy = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
      const catalog = JSON.parse(fs.readFileSync(path.join(root, 'assets/library/studio-catalog.json'), 'utf8'));
      const manifest = runtimeFiles(root, policy, catalog);
      if (!r2Cdn) {
        for (const {abs, key} of manifest.values()) {
          const dest = path.join(outDir, key);
          fs.mkdirSync(path.dirname(dest), {recursive: true});
          fs.copyFileSync(abs, dest);
        }
      }
      for (const name of ['dockview-core', 'rapier', 'three-bvh-csg', 'three-mesh-bvh']) {
        const rel = 'vendor/' + name + '/LICENSE';
        fs.mkdirSync(path.dirname(path.join(outDir, rel)), {recursive: true});
        fs.copyFileSync(path.join(root, rel), path.join(outDir, rel));
      }
      if (shipAll) console.log('[ship-assets] STUDIO_SHIP_ALL=1 — shipping every asset (no policy filter)');
      if (r2Cdn) console.log('[ship-assets] STUDIO_R2_CDN=1 — offloading models/, vendor/mediapipe/ & studio GLBs to Cloudflare R2');

      const cfHeadersSrc = path.resolve(root, 'cloudflare/_headers');
      if (fs.existsSync(cfHeadersSrc)) {
        fs.copyFileSync(cfHeadersSrc, path.join(outDir, '_headers'));
      }

      for (const dir of ['vendor', 'models']) {
        if (!shipAll && dir === 'models') continue;
        const src = path.resolve(root, dir);
        if (!fs.existsSync(src)) continue;
        const dirPolicy = shipAll ? {} : { ...(policy[dir] || {}) };
        if (!shipAll && dir === 'vendor') {
          dirPolicy.excludeDirs = [...(dirPolicy.excludeDirs || []), 'mediapipe'];
        }
        const stats = copyTreeFiltered(src, path.resolve(outDir, dir), dirPolicy);
        const skipped = stats.skipped.length ? `, skipped ${stats.skipped.length} (${stats.skipped.slice(0, 4).join(', ')}${stats.skipped.length > 4 ? ', …' : ''})` : '';
        console.log(`[ship-assets] ${dir}/: ${stats.copied} files, ${mb(stats.bytes)}${skipped}`);
      }

      const brandDir = path.resolve(root, 'assets/brand');
      if (fs.existsSync(brandDir)) {
        const stats = copyTreeFiltered(brandDir, path.resolve(outDir, 'assets/brand'));
        console.log(`[ship-assets] assets/brand/: ${stats.copied} files, ${mb(stats.bytes)}`);
      }

      const animDir = path.resolve(root, 'assets/animations');
      if (shipAll && fs.existsSync(animDir)) {
        const stats = copyTreeFiltered(animDir, path.resolve(outDir, 'assets/animations'));
        console.log(`[ship-assets] assets/animations/: ${stats.copied} files, ${mb(stats.bytes)}`);
      }

      const onlineSrc = path.resolve(root, 'assets/library/online-catalog.json');
      const libraryOut = path.resolve(outDir, 'assets/library');
      fs.mkdirSync(libraryOut, { recursive: true });
      if (fs.existsSync(onlineSrc)) fs.copyFileSync(onlineSrc, path.join(libraryOut, 'online-catalog.json'));

      const kept = new Set();
      let localTotal = 0;
      for (const item of catalog.items) {
        if (item.kind !== 'studio') continue;
        localTotal++;
        const rel = item.url.replace(/^\/+/, '');
        if (!shipAll && (!manifest.has(rel) || item.commercialSafe !== true)) continue;
        if (shipAll) {
          for (const url of [item.url, item.thumb || item.thumbnail || item.preview]) {
            if (!url) continue;
            const key = url.replace(/^\/+/, '');
            const src = path.resolve(root, key);
            if (!src.startsWith(root + path.sep) || !fs.existsSync(src)) continue;
            const dest = path.join(outDir, key);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(src, dest);
          }
        }
        kept.add(item.url);
      }

      const items = (catalog.items || []).filter((it) => it.kind !== 'studio' || kept.has(it.url));
      const byCategory = {};
      for (const it of items) {
        const c = it.studioCategory || 'props';
        byCategory[c] = (byCategory[c] || 0) + 1;
      }
      const localStudio = items.filter((it) => it.kind === 'studio').length;
      const payload = {
        ...catalog,
        note: `${catalog.note || 'Studio catalog'} | Public build ships ${localStudio}/${localTotal} local studio assets (assets/asset-ship-policy.json, max ${policy.library.maxAssetMB} MB each).`,
        counts: {
          localStudio,
          polyhavenCC0: items.filter((it) => it.kind === 'online').length,
          total: items.length,
          byCategory,
        },
        items,
      };
      fs.writeFileSync(path.join(libraryOut, 'studio-catalog.json'), JSON.stringify(payload));
      console.log(`[ship-assets] assets/library: ${localStudio}/${localTotal} studio assets selected, catalog items ${items.length}`);

      // Copy public legal, attribution & SEO/PWA root files so they resolve on static/--dist hosts.
      for (const rootFile of [
        'LICENSE',
        'PRIVACY.md',
        'TERMS.md',
        'THIRD_PARTY_LICENSES.md',
        'robots.txt',
        'sitemap.xml',
        'manifest.webmanifest',
      ]) {
        const docSrc = path.resolve(root, rootFile);
        if (fs.existsSync(docSrc)) {
          fs.copyFileSync(docSrc, path.join(outDir, rootFile));
        }
      }

      // Report the final footprint + any file that a 25 MB-per-file host refuses.
      const limit = Math.max(0, Number(policy.host?.maxFileMB) || 0) * 1024 * 1024;
      const files = [];
      const walkOut = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, entry.name);
          if (entry.isDirectory()) walkOut(p);
          else files.push({ p, size: fs.statSync(p).size });
        }
      };
      walkOut(outDir);
      // Python/Docker cold starts. Keep these outside public assets and R2.
      if (outDir === path.join(root, 'dist')) {
        const cache = path.join(root, '.dist-gzip');
        fs.mkdirSync(cache, {recursive: true});
        const keep = new Set();
        for (const {p, size} of files) {
          if (size < 65536 || size > 6 * 1024 * 1024 || path.dirname(p) !== path.join(outDir, 'assets')) continue;
          if (!/-[A-Za-z0-9_-]{8,}\.(js|css)$/.test(p)) continue;
          const name = path.basename(p) + '.gz';
          keep.add(name);
          fs.writeFileSync(path.join(cache, name), gzipSync(fs.readFileSync(p), {level: 5}));
        }
        for (const name of fs.readdirSync(cache)) {
          if (/-[A-Za-z0-9_-]{8,}\.(js|css)\.gz$/.test(name) && !keep.has(name)) fs.unlinkSync(path.join(cache, name));
        }
      }
      const total = files.reduce((sum, f) => sum + f.size, 0);
      const heavy = files.filter((f) => limit > 0 && f.size > limit).sort((a, b) => b.size - a.size);
      console.log(`[ship-assets] dist total: ${mb(total)} in ${files.length} files`);
      if (heavy.length) {
        for (const f of heavy) {
          console.warn(`[ship-assets] ⚠ ${mb(f.size)} ${path.relative(outDir, f.p)} exceeds the ${policy.host.maxFileMB} MB per-file host limit`);
        }
      }
    },
  };
}

// Vite preview does not interpret Cloudflare's _headers file.
function addonWorkerPolicy(server, preview) {
  server.middlewares.use((req,res,next)=>{
    const url=req.url?.split('?')[0];
    if (preview ? !/^\/assets\/addon-sandbox-worker-[A-Za-z0-9_-]+\.js$/.test(url)
      : url!=='/js/addons/addon-sandbox-worker.js') return next();
    res.setHeader('Content-Type','text/javascript; charset=utf-8');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-eval'; connect-src 'none'; worker-src 'none'; child-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Cache-Control','no-cache');
    if(preview)return next();
    res.end(fs.readFileSync(path.resolve(root,'js/addons/addon-sandbox-worker.js')));
  });
}

const useCloudflarePlugin =
  process.env.CLOUDFLARE_VITE_FORCE_BUILD_OUTPUT === 'true' || process.env.STUDIO_CF_BUILD === '1';

const clientRollupOptions = {
  input: {
    index: path.resolve(root, 'index.html'),
    embed: path.resolve(root, 'embed.html'),
    motion: path.resolve(root, 'motion.html'),
  },
  output: {
    manualChunks(id) {
      if (id.includes('/vendor/three/three.core.js') || id.includes('/vendor/three/three.module.js')) return 'three-core';
      if (id.includes('/vendor/three/three.webgpu.js') || id.includes('/vendor/three/three.tsl.js')) return 'three-webgpu';
      return undefined;
    },
  },
};

export default defineConfig({
  // Runtime code uses root-absolute URLs (/models, /vendor) -> serve at root.
  base: '/',
  esbuild: { jsx:'automatic' },
  server: {
    host:'127.0.0.1',
    cors:false,
    fs:{deny:[
      '.env','.env.*','*.{crt,pem,key}','**/.git/**','**/.studio_token',
      '**/{cloud_data,cloud,cloudflare,supabase,scripts,crates,audit,temp,tmp,.agents,bench_out,.venv}/**',
      '**/{ai_config,cloud_config*}.json','**/*.{py,pyc,sqlite,sqlite3,db,db-wal,db-shm}',
    ]},
    proxy:{ '/api':{target:'http://127.0.0.1:8080',ws:true} },
  },
  publicDir: false, // assets are copied explicitly by copyRuntimeAssets
  resolve: {
    // Mirrors the browser import map in index.html (order matters).
    alias: [
      { find: 'three/webgpu', replacement: vendor('three/three.webgpu.js') },
      { find: 'three/tsl', replacement: vendor('three/three.tsl.js') },
      { find: 'three/addons/', replacement: vendor('three/addons') + '/' },
      { find: 'three/examples/jsm/', replacement: vendor('three/addons') + '/' },
      { find: 'three-mesh-bvh', replacement: vendor('three-mesh-bvh/index.module.js') },
      { find: 'three-bvh-csg', replacement: vendor('three-bvh-csg/index.module.js') },
      { find: 'rapier', replacement: vendor('rapier/rapier.mjs') },
      { find: 'mp4-muxer', replacement: vendor('mp4-muxer/mp4-muxer.mjs') },
      { find: '@pixiv/three-vrm/nodes', replacement: vendor('three-vrm/three-vrm-nodes.module.js') },
      { find: '@pixiv/three-vrm', replacement: vendor('three-vrm/three-vrm.module.js') },
      { find: 'manifold-3d', replacement: vendor('manifold-3d/manifold.js') },
      { find: '@nasedkinpv/opensubdiv-wasm', replacement: vendor('opensubdiv/opensubdiv.mjs') },
      { find: 'xatlas-wasm', replacement: vendor('xatlas/index.mjs') },
      { find: 'meshoptimizer/decoder', replacement: vendor('meshoptimizer/meshopt_decoder.mjs') },
      { find: 'meshoptimizer/encoder', replacement: vendor('meshoptimizer/meshopt_encoder.js') },
      { find: 'meshoptimizer/simplifier', replacement: vendor('meshoptimizer/meshopt_simplifier.js') },
      { find: /^meshoptimizer$/, replacement: vendor('meshoptimizer/index.js') },
      { find: '@gltf-transform/core', replacement: vendor('gltf-transform/core.mjs') },
      { find: '@gltf-transform/extensions', replacement: vendor('gltf-transform/extensions.mjs') },
      { find: '@gltf-transform/functions', replacement: vendor('gltf-transform/functions.mjs') },
      { find: /^three$/, replacement: vendor('three/three.module.js') },
    ],
  },
  plugins: [
    {
      name: 'studio-addon-worker-policy',
      configureServer(server) { addonWorkerPolicy(server,false); },
      configurePreviewServer(server) { addonWorkerPolicy(server,true); },
    },
    ...(useCloudflarePlugin ? [cloudflare()] : []),
    bundleDynamicAddons(),
    bundleGeometryWorker(),
    stripImportMaps(),
    shipRuntimeAssets(),
  ],
  ...(useCloudflarePlugin
    ? {
        environments: {
          client: {
            build: {
              sourcemap: false,
              rollupOptions: clientRollupOptions,
            },
          },
        },
      }
    : {}),
  build: {
    outDir: 'dist',
    license: {fileName:'DEPENDENCY_LICENSES.md'},
    target: 'es2022', // geometry-worker.js uses top-level await
    sourcemap: false, // 0% source maps in commercial production builds
    ...(useCloudflarePlugin ? {} : { rollupOptions: clientRollupOptions }),
    chunkSizeWarningLimit: 5000, // rapier compat chunk is ~4 MB by design
  },
  worker: {
    format: 'es', // module workers + top-level await in geometry-worker.js
    plugins: () => [bundleGeometryWorker()],
  },
});
#!/usr/bin/env node
/**
 * Syncs vendored Three.js r187.0 builds + used addons (including transitive JSM deps)
 * and @pixiv/three-vrm/nodes from installed node_modules into vendor/, then applies
 * Studio's verified glTF exporter/loader patches idempotently.
 */
import fs from 'node:fs';
import { patchUsdWriter } from './sync_three_usd_patches.mjs';
import { patchPlyLoader } from './sync_three_ply_patches.mjs';
import { patchFbxLoader } from './sync_three_fbx_patches.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyStudioGltfPatches } from './sync_three_gltf_patches.mjs';
import { patchGltfImages } from './sync_three_image_patches.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcBuild = path.join(ROOT, 'node_modules/three/build');
const srcJsm = path.join(ROOT, 'node_modules/three/examples/jsm');
const dstThree = path.join(ROOT, 'vendor/three');
const dstAddons = path.join(dstThree, 'addons');

const copy = (src, dst) => {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
};

for (const file of ['three.core.js', 'three.module.js', 'three.webgpu.js', 'three.tsl.js']) {
  copy(path.join(srcBuild, file), path.join(dstThree, file));
}

const obsolete = path.join(dstAddons, 'utils/TextureUtils.js');
if (fs.existsSync(obsolete)) fs.rmSync(obsolete);

const rewriteBareThreeSpecifiers = (code, normRel) => {
  const relDir = path.posix.dirname(normRel);
  const toThreeRoot = relDir === '.' ? '..' : path.posix.relative(`addons/${relDir}`, '.');
  const map = {
    three: `${toThreeRoot}/three.module.js`,
    'three/webgpu': `${toThreeRoot}/three.webgpu.js`,
    'three/tsl': `${toThreeRoot}/three.tsl.js`,
  };
  return code.replace(
    /(\bfrom\s*['"]|\bimport\s*\(\s*['"])(three(?:\/(?:webgpu|tsl))?)(['"])/g,
    (_, pre, spec, post) => `${pre}${map[spec]}${post}`,
  );
};

const synced = new Set();
const syncAddon = (rel) => {
  const norm = rel.replace(/\\/g, '/');
  if (synced.has(norm)) return;
  const src = path.join(srcJsm, norm);
  if (!fs.existsSync(src)) return;
  synced.add(norm);
  const raw = fs.readFileSync(src, 'utf8');
  const outPath = path.join(dstAddons, norm);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, rewriteBareThreeSpecifiers(raw, norm), 'utf8');
  for (const m of raw.matchAll(/from\s+['"](\.\.?\/[^'"]+)['"]|import\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g)) {
    const dep = path.posix.normalize(path.posix.join(path.posix.dirname(norm), m[1] || m[2]));
    if (!dep.startsWith('..') && /\.(js|mjs)$/.test(dep)) syncAddon(dep);
  }
};

const walkExisting = (dir) => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkExisting(full);
    else if (/\.(js|mjs)$/.test(ent.name)) syncAddon(path.relative(dstAddons, full));
  }
};
walkExisting(dstAddons);

for (const rel of [
  'loaders/HDRLoader.js',
  'loaders/3MFLoader.js',
  'exporters/USDZExporter.js',
  'objects/SkyMesh.js',
  'utils/WebGLTextureUtils.js',
  'utils/WebGPUTextureUtils.js',
  'utils/CameraUtils.js',
  'tsl/display/GTAONode.js',
  'tsl/display/BloomNode.js',
  'tsl/display/DepthOfFieldNode.js',
]) {
  syncAddon(rel);
}

copy(path.join(ROOT, 'node_modules/three/LICENSE'), path.join(dstThree, 'LICENSE'));
copy(
  path.join(ROOT, 'node_modules/@pixiv/three-vrm/lib/nodes/index.module.js'),
  path.join(ROOT, 'vendor/three-vrm/three-vrm-nodes.module.js'),
);

applyStudioGltfPatches(dstAddons);
patchGltfImages(dstAddons);
const fbx = path.join(dstAddons,'loaders/FBXLoader.js');
fs.writeFileSync(fbx,patchFbxLoader(fs.readFileSync(fbx,'utf8')));
const ply = path.join(dstAddons,'loaders/PLYLoader.js');
fs.writeFileSync(ply,patchPlyLoader(fs.readFileSync(ply,'utf8')));

// Keep upstream geometry, material graphs and ZIP alignment. Let the host
// supply encoded image bytes for DataTextures and runtimes without canvas.
const writer = path.join(dstAddons,'exporters/USDZExporter.js');
const usdz = patchUsdWriter(fs.readFileSync(writer,'utf8'));
const pixelAnchor = 'const canvas = imageToCanvas(';
if (!usdz.includes(pixelAnchor)) throw new Error('Check USDZ canvas bridge on upgrade.');
fs.writeFileSync(writer, usdz.replace(pixelAnchor, () => [
  'const encoded = await options.encodeImage?.( texture );',
  '\t\t\tif ( encoded ) {',
  "\t\t\t\tfiles[ 'textures/Texture_' + id + '.' + getTextureExtension( texture ) ] = encoded;",
  '\t\t\t\tcontinue;',
  '\t\t\t}',
  '\t\t\t' + pixelAnchor,
].join('\n')));

const coreTxt = fs.readFileSync(path.join(dstThree, 'three.core.js'), 'utf8');
const rev = coreTxt.match(/REVISION\s*=\s*['"]([^'"]+)['"]/)?.[1] || '?';
console.log(`[sync_three_vendor] Synced Three.js r${rev} (${synced.size} addons + @pixiv/three-vrm/nodes + glTF patches)`);

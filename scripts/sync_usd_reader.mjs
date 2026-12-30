// Rebuild with node scripts/sync_usd_reader.mjs. Only the USD -> GLB path
// is shipped. No glTF -> USD writers, network resolver or Draco bootstrap.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = path.join(root,'node_modules/usd-gltf');
const dst = path.join(root,'vendor/usd-gltf');
const { version } = JSON.parse(fs.readFileSync(path.join(pkg,'package.json')));
if (version !== '0.3.4') throw new Error('Recheck the USD layer, material and UV fixtures before upgrading.');

function patch(source, before, after) {
  const parts = source.split(before);
  if (parts.length !== 2) throw new Error('Check usd-gltf integration at ' + before);
  return parts.join(after);
}

function adapt(filename, source) {
  if (filename === 'stage.js') {
    // Missing compositions must never become partial "success".
    source = patch(source, 'console.warn( `usd-gltf: ${ e.message }` );', 'throw e;');
    source = patch(source, 'if ( ! primPath ) continue;',
      "if ( ! primPath ) throw new Error( 'USD reference needs a defaultPrim or explicit path.' );");
    // A file can exist while the referenced prim has been renamed. Inspect
    // the whole layer stack (including sublayers) before accepting the arc.
    source = patch(source, 'this.expand( new Node( stack, primPath, primPath, stagePath, offset ), stagePath, out, depth + 1 );',
      `const referenced = new Node( stack, primPath, primPath, stagePath, offset );
        if ( ! referenced.specs.length ) throw new Error( 'Unresolved USD reference: ' + primPath + ' at ' + stagePath );
        this.expand( referenced, stagePath, out, depth + 1 );`);
    source = patch(source,'if ( depth > 32 ) return;',
      "if ( depth > 32 ) throw new Error('USD composition is cyclic or too deep.');");
  }
  if (filename === 'reader.js') {
    source = patch(source, 'const warned = new Set();','');
    source = patch(source, 'if ( warned.has( key ) ) return;\n\twarned.add( key );\n\tconsole.warn( message );',
      'throw new Error( message );');
  }
  if (filename === 'usd-to-gltf.js') {
    source = patch(source, 'const node = { name: prim.name };',
      "const node = { name: prim.getMetadata( 'displayName' ) || prim.name };");
    // The material alone omits editable UV layers and may encounter st2
    // before st. Keep authored sets before collecting shader references.
    source = patch(source,'const uvNames = new Set();',`const uvNames = new Set();
    for ( const name of [ 'st', 'st0', 'st1', 'st2', 'st3' ] ) {
      if ( prim.getProperty( 'primvars:' + name ) ) uvNames.add( name );
    }`);
  }
  if (filename === 'usd-material.js') {
    source = patch(source, '{ name: material.name }',
      "{ name: material.getMetadata( 'displayName' ) || material.name }");
    // Optional sampler metadata on our exported UsdUVTexture. Same hint
    // as our glTF exports, ignored by viewers that don't implement it.
    source = patch(source,'return { file: file.resolved, uv,',
      "return { file: file.resolved, anis: shader.getProperty( 'studio:filterAnisotropy' )?.value, uv,");
    source = patch(source, "sampler( wrapS, wrapT )", "sampler( wrapS, wrapT, anis )");
    source = patch(source, "wrapS + '/' + wrapT;", "wrapS + '/' + wrapT + '/' + anis;");
    source = patch(source, 'this.samplers.set( key, json.samplers.push(', `if ( Number.isInteger( anis ) && anis > 1 && anis <= 16 ) s.extras = { studioAnisotropy: anis };
      this.samplers.set( key, json.samplers.push(`);
    source = patch(source, "tex.wrapS + '|' + tex.wrapT;", "tex.wrapS + '|' + tex.wrapT + '|' + tex.anis;");
    source = patch(source,'this.sampler( tex.wrapS, tex.wrapT )','this.sampler( tex.wrapS, tex.wrapT, tex.anis )');
  }
  return source;
}

const { outputFiles } = await build({
  stdin: {
    contents: `export { openStage } from './usd/stage.js';
      export { USDToGLTF } from './convert/usd-to-gltf.js';
      export { Budget } from './limits.js';`,
    resolveDir: path.join(pkg,'src'),
  },
  platform:'browser', target:'es2022', format:'esm', write:false, bundle:true, minify:true,
  banner:{ js:'/*! usd-gltf '+version+' | MIT (c) 2026 Richard Monette | see LICENSE and scripts/sync_usd_reader.mjs */' },
  plugins:[{
    name:'usd-import-integrity',
    setup(ctx) {
      ctx.onLoad({filter:/[\\/](?:usd[\\/](?:stage|usdc[\\/]reader)|convert[\\/]usd-(?:material|to-gltf))\.js$/}, ({path:file}) => ({
        contents:adapt(path.basename(file), fs.readFileSync(file,'utf8')),loader:'js',
      }));
    },
  }],
});
fs.mkdirSync(dst,{recursive:true});
fs.writeFileSync(path.join(dst,'reader.js'),outputFiles[0].contents);
fs.copyFileSync(path.join(pkg,'LICENSE'),path.join(dst,'LICENSE'));
console.log('usd-gltf ' + version + ' reader ' + outputFiles[0].contents.length + ' bytes.');

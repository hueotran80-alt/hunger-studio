// Standalone ES module for the existing Python server and static browser suites.
// Vite uses the same TSX source directly, never this artifact.
import { build } from 'esbuild';
await build({
  entryPoints:['src/ui/shell.tsx'], outfile:'js/ui/shell.generated.js',
  bundle:true, format:'esm', target:'es2022', minify:true,
  define:{'process.env.NODE_ENV':'"production"'}
});

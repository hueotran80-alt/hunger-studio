// Vite resolves TSX. Python's static host serves the npm-prepared ESM instead.
let pending;
export function loadShell() {
  const staticModule = "./shell.generated.js";
  pending ??= (import.meta.env?.MODE
    ? import('../../src/ui/shell.tsx')
    : import(/* @vite-ignore */ staticModule)
  ).catch(error => { pending = null; throw error; });
  return pending;
}

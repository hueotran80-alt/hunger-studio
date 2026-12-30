import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assimpPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../vendor/assimpjs/assimpjs.js');

export function loadVendoredAssimpFactory() {
  const code = fs.readFileSync(assimpPath, 'utf8');
  const mod = { exports: {} };
  const fn = vm.runInThisContext(
    `(function(module, exports, require, __filename, __dirname) { ${code}\nreturn module.exports || assimpjs; })`,
    { filename: assimpPath }
  );
  return fn(mod, mod.exports, require, assimpPath, path.dirname(assimpPath));
}

// Substitute only browser APIs. XML query selectors, PNG decoding and the
// vendored Assimp WASM converter all execute on the actual input bytes.
export async function installExchangeHost() {
  const { PNG } = await import('pngjs');
  const { DOMParser } = await import('linkedom/worker');
  const { terminateAssimpWorker } = await import('../../js/core/assimp-client.js');
  const assimp = await loadVendoredAssimpFactory()();
  class ImageElement extends EventTarget {
    set src(url) {
      if (!/^(blob:|data:)/.test(url)) throw new Error('Unexpected network asset: '+url);
      fetch(url).then(r => r.arrayBuffer()).then(bytes => {
        Object.assign(this,PNG.sync.read(Buffer.from(bytes)));
        this.dispatchEvent(new Event('load'));
      }).catch(() => this.dispatchEvent(new Event('error')));
    }
  }
  const host = {
    self:{ assimpjs:async () => assimp, URL },
    importScripts() {},
    DOMParser,
    document:{ createElementNS(ns,tag) {
      if (tag !== 'img') throw new Error('Unexpected element: '+tag);
      return new ImageElement();
    } },
    Worker:class {
      postMessage(data) {
        self.postMessage = result => this.onmessage({data:result});
        self.onmessage({data});
      }
      terminate(){}
    },
  };
  const old = Object.fromEntries(Object.keys(host).map(name => [name,globalThis[name]]));
  Object.assign(globalThis,host);
  await import('../../js/workers/assimp-worker.js');
  return () => {
    terminateAssimpWorker();
    for (const [key,value] of Object.entries(old)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  };
}

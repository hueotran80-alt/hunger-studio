/**
 * @file wf-shade-restir.js
 * @description Loader & include-assembler for `wf-shade-restir.wgsl` across Browser, Vite builds, and Node tests.
 */

import {
  WGSL_CORE_STRUCTS,
  WGSL_WF_STEP_STRUCT,
  WGSL_QMC_LIB,
  WGSL_TEX_SAMPLING_LIB,
  WGSL_ENV_EVAL_LIB,
  WGSL_LIGHT_ACCESS_LIB,
  WGSL_ENV_CDF_LIB,
  WGSL_AABB_HELPER,
  WGSL_INST_PREV_LIB,
  WGSL_SCENE_ATTR_LIB,
  WGSL_BVH_TRAVERSAL_LIB,
  WGSL_SHADOW_TRANSMITTANCE_LIB,
  WGSL_SHADOW_TRANSMITTANCE_RESAMPLE_LIB,
  WGSL_PRINCIPLED_BSDF_LIB,
  WGSL_SHADOW_TERMINATOR_LIB,
  WGSL_LIGHT_BVH_LIB,
  WGSL_AOV_PACK_LIB,
} from './webgpu-wgsl-core.js';
import { WGSL_SHADER_VM_LIB, WGSL_SHADER_VM_META_LIB, WGSL_SHADER_VM_CORE_LIB } from './webgpu-shader-vm.js';

let _rawPromise = null;
let _rawCache = null;

/** Synchronously loads raw `wf-shade-restir.wgsl` text in Node ESM (or returns cached text). */
export function loadWfShadeRestirRawSync() {
  if (_rawCache !== null) return _rawCache;
  if (typeof process !== 'undefined' && process.versions?.node && typeof process.getBuiltinModule === 'function') {
    const fs = process.getBuiltinModule('node:fs');
    const url = new URL('./wf-shade-restir.wgsl', import.meta.url);
    if (url.protocol === 'file:') {
      _rawCache = fs.readFileSync(url, 'utf8');
      return _rawCache;
    }
  }
  return '';
}

/** Loads raw `wf-shade-restir.wgsl` text asynchronously (cached). */
export async function loadWfShadeRestirRaw() {
  if (_rawCache !== null) return _rawCache;
  if (_rawPromise) return _rawPromise;
  _rawPromise = (async () => {
    const url = new URL('./wf-shade-restir.wgsl', import.meta.url);
    if (typeof process !== 'undefined' && process.versions?.node && url.protocol === 'file:') {
      const fs = await import('node:fs');
      _rawCache = fs.readFileSync(url, 'utf8');
      return _rawCache;
    }
    const res = await fetch(url.href);
    if (!res.ok) throw new Error(`Failed to fetch wf-shade-restir.wgsl: HTTP ${res.status}`);
    _rawCache = await res.text();
    return _rawCache;
  })();
  return _rawPromise;
}

/** Splits `wf-shade-restir.wgsl` by `// === SECTION: <NAME> ===` and expands `// @include <TOKEN>` markers. */
export function assembleWgslSections(raw, extraIncludes = {}) {
  const baseIncludes = {
    WGSL_CORE_STRUCTS,
    WGSL_WF_STEP_STRUCT,
    WGSL_QMC_LIB,
    WGSL_TEX_SAMPLING_LIB,
    WGSL_ENV_EVAL_LIB,
    WGSL_LIGHT_ACCESS_LIB,
    WGSL_ENV_CDF_LIB,
    WGSL_AABB_HELPER,
    WGSL_INST_PREV_LIB,
    WGSL_SCENE_ATTR_LIB,
    WGSL_BVH_TRAVERSAL_LIB,
    WGSL_SHADER_VM_LIB,
    WGSL_SHADER_VM_META_LIB,
    WGSL_SHADER_VM_CORE_LIB,
    WGSL_SHADOW_TRANSMITTANCE_LIB,
    WGSL_SHADOW_TRANSMITTANCE_RESAMPLE_LIB,
    WGSL_PRINCIPLED_BSDF_LIB,
    WGSL_SHADOW_TERMINATOR_LIB,
    WGSL_LIGHT_BVH_LIB,
    WGSL_AOV_PACK_LIB,
    ...extraIncludes,
  };

  const sections = {};
  const lines = String(raw || '').split('\n');
  let curName = null;
  let curLines = [];
  const flush = () => {
    if (!curName) return;
    const text = curLines.join('\n').replace(/^\s*\/\/\s*@include\s+([A-Z0-9_]+)\s*$/gm, (_, tok) => {
      if (baseIncludes[tok] == null) {
        throw new Error(`Unknown WGSL include token in wf-shade-restir.wgsl: ${tok}`);
      }
      return baseIncludes[tok];
    });
    sections[curName] = text;
    curLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^\s*\/\/\s*===\s*SECTION:\s*([A-Z0-9_]+)\s*===\s*$/.exec(line);
    if (m) {
      flush();
      curName = m[1];
    } else if (curName) {
      curLines.push(line);
    }
  }
  flush();
  return sections;
}

/** Loads and assembles all sections of `wf-shade-restir.wgsl`. */
export async function loadWfShadeRestirShaders(extraIncludes = {}) {
  const raw = await loadWfShadeRestirRaw();
  return assembleWgslSections(raw, extraIncludes);
}

/** Synchronously assembles `wf-shade-restir.wgsl` sections when available (Node tests). */
export function assembleWfShadeRestirShadersSync(extraIncludes = {}) {
  const raw = loadWfShadeRestirRawSync();
  return raw ? assembleWgslSections(raw, extraIncludes) : {};
}

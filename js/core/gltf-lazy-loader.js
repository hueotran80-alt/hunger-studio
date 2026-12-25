/**
 * Lazy GLTF/GLB/VRM Loader Bridge (zero cold-boot @pixiv/three-vrm / GLTFLoader import).
 * All loader instantiations stay strictly in `js/core/gltf-loader-factory.js`.
 * File: js/core/gltf-lazy-loader.js
 */
import { getVRMNodeMaterialClass, setVRMNodeMaterialClass } from '../animation/vrm-runtime.js';

let _factoryPromise = null;
let _vrmNodesAttempted = false;
let _cachedSetupLoadedVRM = null;

async function _loadFactory(options = {}) {
  if (!_factoryPromise) {
    _factoryPromise = import('./gltf-loader-factory.js').catch((err) => {
      _factoryPromise = null;
      throw err;
    });
  }
  const mod = await _factoryPromise;
  if (!_cachedSetupLoadedVRM && mod?.finalizeLoadedGLTF) {
    _cachedSetupLoadedVRM = (g) => mod.finalizeLoadedGLTF(g, { vrm: true });
  }
  // Lazily register MToonNodeMaterial on WebGPU only when loading a real GLTF/VRM asset.
  if (
    options.vrm !== false &&
    !_vrmNodesAttempted &&
    !getVRMNodeMaterialClass() &&
    typeof window !== 'undefined' &&
    window.engine?.renderer?.isWebGPURenderer
  ) {
    _vrmNodesAttempted = true;
    try {
      const nodes = await import('@pixiv/three-vrm/nodes');
      if (nodes?.MToonNodeMaterial) setVRMNodeMaterialClass(nodes.MToonNodeMaterial);
    } catch (_) { /* WebGL / non-node fallback */ }
  }
  return mod;
}

/**
 * Dynamically loads the unified GLTFLoader factory and runs `fn(loader, handle)` with deterministic disposal.
 */
export async function withGLTFLoader(fn, options = {}) {
  const { withGLTFLoader: run } = await _loadFactory(options);
  return run(fn, options);
}

/**
 * Synchronously finalizes a parsed GLTF payload (uses already-loaded factory when VRM is present).
 */
export function finalizeLoadedGLTF(gltf, { vrm = true } = {}) {
  if (vrm && gltf?.userData?.vrm && typeof _cachedSetupLoadedVRM === 'function') {
    _cachedSetupLoadedVRM(gltf);
  }
  return {
    gltf,
    root: gltf?.scene || gltf?.scenes?.[0] || null,
    vrm: gltf?.userData?.vrm || null,
  };
}

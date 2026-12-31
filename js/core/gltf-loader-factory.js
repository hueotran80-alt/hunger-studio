/**
 * Unified GLTF / GLB / VRM Loader Factory (zero DOM dependencies).
 * Ensures every import path across Studio, Mocap, Embed, Prefabs, Asset Browser,
 * and Agents shares DRACOLoader, VRMLoaderPlugin, and MeshoptDecoder consistently.
 * File: js/core/gltf-loader-factory.js
 */
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { registerVRMLoader, setupLoadedVRM } from '../animation/vrm-adapter.js';
import { checkGltfResources } from './gltf-integrity.js';
import { studioExtrasPlugin } from './gltf-extras.js';
import { loadVariants } from './gltf-variants.js';

/**
 * Resolve the vendored Draco decoder directory cleanly across HTTP(S) pages,
 * Vite bundled chunks, and Node test runners.
 * @returns {string}
 */
export function resolveDefaultDracoDecoderPath() {
  if (typeof window !== 'undefined' && window.location && /^https?:$/i.test(window.location.protocol)) {
    return '/vendor/three/addons/libs/draco/gltf/';
  }
  return new URL('../../vendor/three/addons/libs/draco/gltf/', import.meta.url).href;
}

/**
 * Create a configured GLTFLoader with Draco, VRM 0.x/1.0, and optional Meshopt support.
 * @param {Object} [options]
 * @returns {{ loader: GLTFLoader, draco: DRACOLoader|null, dispose: () => void }}
 */
export function createGLTFLoader(options = {}) {
  const {
    manager = undefined,
    draco = true,
    dracoDecoderPath = undefined,
    dracoDecoderType = 'wasm',
    vrm = true,
    meshopt = true,
    meshoptDecoder = undefined,
    crossOrigin = undefined,
  } = options;

  const loader = manager ? new GLTFLoader(manager) : new GLTFLoader();
  loader.register(studioExtrasPlugin);
  loader.register(loadVariants);
  loader.register(parser => ({
    name:'StudioIntegrity',
    async beforeRoot() { checkGltfResources(parser, options); },
  }));
  if (crossOrigin) {
    loader.setCrossOrigin(crossOrigin);
  }
  if (vrm) {
    registerVRMLoader(loader);
  }

  let dracoLoader = null;
  if (draco) {
    try {
      dracoLoader = new DRACOLoader();
      dracoLoader.setDecoderPath(dracoDecoderPath || resolveDefaultDracoDecoderPath());
      if (dracoDecoderType && typeof dracoLoader.setDecoderConfig === 'function') {
        dracoLoader.setDecoderConfig({ type: dracoDecoderType });
      }
      loader.setDRACOLoader(dracoLoader);
    } catch (_) {
      // Minimal/headless runtimes without Worker support gracefully skip Draco worker setup
      try { dracoLoader?.dispose?.(); } catch (_) { /* ignore */ }
      dracoLoader = null;
    }
  }

  const resolvedMeshopt =
    meshoptDecoder ||
    (meshopt
      ? (MeshoptDecoder && MeshoptDecoder.supported !== false
        ? MeshoptDecoder
        : (typeof globalThis !== 'undefined' ? globalThis.MeshoptDecoder : null))
      : null);
  if (resolvedMeshopt && typeof loader.setMeshoptDecoder === 'function') {
    loader.setMeshoptDecoder(resolvedMeshopt);
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      dracoLoader?.dispose?.();
    } catch (_) {
      // Ignore cleanup errors on already-terminated workers
    }
    dracoLoader = null;
  };

  return { loader, draco: dracoLoader, dispose };
}

/**
 * Run an async loader operation and deterministically dispose temporary Draco workers.
 * @template T
 * @param {(loader: GLTFLoader, handle: { loader: GLTFLoader, draco: DRACOLoader|null, dispose: () => void }) => Promise<T>} fn
 * @param {Object} [options]
 * @returns {Promise<T>}
 */
export async function withGLTFLoader(fn, options = {}) {
  const handle = createGLTFLoader(options);
  try {
    return await fn(handle.loader, handle);
  } finally {
    handle.dispose();
  }
}

/**
 * Finalize a parsed GLTF payload (applying VRM 0.x/1.0 normalization when present).
 * @param {Object} gltf
 * @param {{ vrm?: boolean }} [options]
 * @returns {{ gltf: Object, root: Object|null, vrm: Object|null }}
 */
export function finalizeLoadedGLTF(gltf, { vrm = true } = {}) {
  if (vrm && gltf) {
    setupLoadedVRM(gltf);
  }
  return {
    gltf,
    root: gltf?.scene || gltf?.scenes?.[0] || null,
    vrm: gltf?.userData?.vrm || null,
  };
}

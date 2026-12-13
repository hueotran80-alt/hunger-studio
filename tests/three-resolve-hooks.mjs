/**
 * Resolves the browser import map (`three`, `three/addons/*`) for Node tests.
 * File: tests/three-resolve-hooks.mjs
 *
 * index.html maps bare specifiers through an import map; Node has no import
 * maps, so this hook maps them to the same vendored files the browser loads.
 * Usage: node --import ./tests/three-resolve-hooks.mjs tests/<test>.mjs
 */
import { registerHooks } from 'node:module';

const vendorRoot = new URL('../vendor/three/', import.meta.url);
const ADDONS = 'three/addons/';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'three') {
      return { url: new URL('three.module.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'three/webgpu') {
      return { url: new URL('three.webgpu.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'three/tsl') {
      return { url: new URL('three.tsl.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'three-mesh-bvh') {
      return { url: new URL('../three-mesh-bvh/index.module.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'three-bvh-csg') {
      return { url: new URL('../three-bvh-csg/index.module.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'rapier') {
      return { url: new URL('../rapier/rapier.mjs', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'mp4-muxer') {
      return { url: new URL('../mp4-muxer/mp4-muxer.mjs', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === '@pixiv/three-vrm/nodes') {
      return { url: new URL('../three-vrm/three-vrm-nodes.module.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === '@pixiv/three-vrm') {
      return { url: new URL('../three-vrm/three-vrm.module.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'manifold-3d') {
      return { url: new URL('../manifold-3d/manifold.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === '@nasedkinpv/opensubdiv-wasm') {
      return { url: new URL('../opensubdiv/opensubdiv.mjs', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'xatlas-wasm') {
      return { url: new URL('../xatlas/index.mjs', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'meshoptimizer') {
      return { url: new URL('../meshoptimizer/index.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'meshoptimizer/decoder') {
      return { url: new URL('../meshoptimizer/meshopt_decoder.mjs', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'meshoptimizer/encoder') {
      return { url: new URL('../meshoptimizer/meshopt_encoder.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === 'meshoptimizer/simplifier') {
      return { url: new URL('../meshoptimizer/meshopt_simplifier.js', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === '@gltf-transform/core') {
      return { url: new URL('../gltf-transform/core.mjs', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === '@gltf-transform/extensions') {
      return { url: new URL('../gltf-transform/extensions.mjs', vendorRoot).href, shortCircuit: true };
    }
    if (specifier === '@gltf-transform/functions') {
      return { url: new URL('../gltf-transform/functions.mjs', vendorRoot).href, shortCircuit: true };
    }
    if (specifier.startsWith(ADDONS)) {
      return { url: new URL(`addons/${specifier.slice(ADDONS.length)}`, vendorRoot).href, shortCircuit: true };
    }
    if (specifier.startsWith('three/examples/jsm/')) {
      return { url: new URL(`addons/${specifier.slice('three/examples/jsm/'.length)}`, vendorRoot).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

/**
 * VRM 0.x / 1.0 Loader Adapter (loaded on demand when importing GLTF/VRM files).
 * Runtime-only helpers live in `js/animation/vrm-runtime.js` (re-exported here
 * for full API compatibility without pulling `@pixiv/three-vrm` into cold boot).
 * File: js/animation/vrm-adapter.js
 */
import { VRMLoaderPlugin, MToonMaterialLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { getVRMNodeMaterialClass } from './vrm-runtime.js';

export {
  setVRMNodeMaterialClass,
  getVRMNodeMaterialClass,
  extractVRMHumanoidRig,
  applyFaceWeightsToVRM,
  updateVRMRuntime,
  collectVRMRoots,
  prepareVRMExportMaterials,
  bakeVRMNormalizedToRawTrack,
  inspectVRMSpringBones,
  updateVRMSpringBone,
  resetVRMSpringBones,
  captureVRMSpringBoneSnapshot,
  restoreVRMSpringBoneSnapshot,
} from './vrm-runtime.js';

const _registeredLoaders = new WeakSet();

export function registerVRMLoader(gltfLoader, options = {}) {
  if (!gltfLoader || typeof gltfLoader.register !== 'function' || _registeredLoaders.has(gltfLoader)) return false;
  _registeredLoaders.add(gltfLoader);
  const nodeMatCls = options.useNodeMaterial === false
    ? null
    : (options.mtoonMaterialType || getVRMNodeMaterialClass());
  gltfLoader.register((parser) => (
    nodeMatCls
      ? new VRMLoaderPlugin(parser, { mtoonMaterialPlugin: new MToonMaterialLoaderPlugin(parser, { materialType: nodeMatCls }) })
      : new VRMLoaderPlugin(parser)
  ));
  return true;
}

export function setupLoadedVRM(gltf) {
  const vrm = gltf?.userData?.vrm || null;
  if (!vrm || !vrm.scene) return null;
  VRMUtils.rotateVRM0(vrm);
  vrm.springBoneManager?.reset?.();
  const ud = (vrm.scene.userData = vrm.scene.userData || {});
  Object.defineProperty(ud, 'vrm', { value: vrm, writable: true, configurable: true, enumerable: false });
  ud.isVRM = true;
  ud.vrmVersion = vrm.meta?.metaVersion ?? (gltf?.parser?.json?.extensions?.VRMC_vrm ? '1' : '0');
  ud.vrmMetadata = vrm.meta || ud.vrmMetadata || null;
  vrm.scene.updateMatrixWorld?.(true);
  return vrm;
}

// A GLB transports the evaluated mesh. Editable stacks and their source
// geometry have a separate, typed codec in WBS. Never trust JSON as a live
// geometry, material, or LOD cache, even when importing older Studio exports.
const localFields = [
  'baseGeometry', 'modifierStack', 'stackRevision', 'meshDetailFactor',
  'autoLOD', '_autoLodGeoms', '_autoLodTier', '_origCastShadow',
  '__importedMaterial', '__originalMaterial', '__boolOrigMaterial',
  '_slotBuckets', '_allMatrices', '_detachedRigHelpers', 'vrm',
  // These control ownership, persistence or editing in Studio. In particular
  // a re-imported Scene_Collection must never become a disposable helper.
  'isSystemObject', 'isSystemHelper', 'isHelper', 'isLightHelper', 'selectable', 'dataBlockIds',
  'occtBrep', 'cadMeta', 'cadSource', 'cadSourceFormat', '_uvSeams', '_gltfDocument', '_gltfLightAim', '__proto__',
  'agentId', 'collectionId', 'collectionRenderable', 'collectionHoldout', '_gltfLabel',
  '_baseEnvMapIntensity', '_lastGlobalEnvIntensity', 'studioExplicitFlipY', '_gltfCameraName', '_gltfAutoAspect',
  'isCameraObject', 'isCameraData', 'isCameraPart', 'isCameraBody', 'cameraHelper',
];

// The viewport also caches live Object3Ds in light.userData. Dropping the
// children alone still embeds their complete Three JSON in node extras.
const lightFields = ['lightHelper', 'lightHelperSelected', 'influenceOverlay',
  'showInfluence', '_shadowDesired', '_shadowSuppressedByBudget', '_gltfLightName'];

export function portableExtras(data, isLight = false) {
  const result = { ...data };
  for (const name of localFields) delete result[name];
  if (isLight) for (const name of lightFields) delete result[name];
  // Older files may have leaked primitive-local indices into node extras.
  // The missing document table cannot be reconstructed from those indices.
  if (result.gltfExtensions?.KHR_materials_variants) {
    const { KHR_materials_variants, ...others } = result.gltfExtensions;
    if (Object.keys(others).length) result.gltfExtensions = others;
    else delete result.gltfExtensions;
  }
  // A GLB carries the evaluated instances, never a live scatter controller.
  // Stale flags from older exports would discard them during WBS restore.
  if (result.isScatterGroup) {
    for (const name of ['isScatterGroup','scatterSpec','instanceCount','boundingRadius']) delete result[name];
  }
  if (result.scatterLodTier != null) {
    for (const name of ['scatterLodTier','scatterSlotIndex','hideInOutliner']) delete result[name];
  }
  return result;
}

// Binding paths need Three's unique, sanitized names until the writer has
// resolved every animation target. A later editor rename takes precedence.
export function originalLabel(node) {
  const label = node.userData?._gltfLabel;
  if (node.name === label?.binding && typeof label?.name === 'string') return label.name;
}

// Filter before Three copies extras into userData. Preserve user-defined
// properties (including nested properties), extensions and VRM plugin state.
export function studioExtrasPlugin(parser) {
  const clean = def => {
    if (def.extras && typeof def.extras === 'object') {
      def.extras = portableExtras(def.extras, !!def.extensions?.KHR_lights_punctual);
    }
  };
  return {
    name: 'StudioExtras',
    afterRoot({ scenes }) {
      // GLTFLoader represents each document scene as a Group. Keep this
      // provenance locally across WBS saves, independent of the file name.
      const shared = new Map();
      for (const scene of scenes || []) {
        scene.userData._gltfDocument = true;
        scene.traverse(node => {
          const def = parser.json?.nodes?.[parser.associations?.get(node)?.nodes];
          delete node.userData._gltfLabel;
          if (typeof def?.name === 'string' && def.name !== node.name) {
            node.userData._gltfLabel = { name:def.name, binding:node.name };
          }
          if (node.isCamera) {
            const lens = parser.json.cameras?.[def?.camera];
            if (typeof lens?.name === 'string') node.userData._gltfCameraName = lens.name;
            if (lens?.perspective && lens.perspective.aspectRatio == null) node.userData._gltfAutoAspect = true;
          }
          if (node.isLight) {
            // The scene node and the emitter definition have independent
            // labels. GLTFLoader assigns the node label to the live light.
            const index = def?.extensions?.KHR_lights_punctual?.light;
            const name = parser.json.extensions?.KHR_lights_punctual?.lights?.[index]?.name;
            delete node.userData._gltfLightName;
            if (typeof name === 'string' && name !== def?.name) node.userData._gltfLightName = name;
          }
          if (node.isDirectionalLight || node.isSpotLight) {
            // A reused glTF light can be cloned with target detached from
            // its child. Only the generated aim lacks a glTF association.
            const aim = node.children.find(c => c.type === 'Object3D' && !parser.associations.has(c));
            if (aim) {
              node.target = aim;
              aim.userData._gltfLightAim = true;
            }
          }
          // Three clones a material on primitives without tangents to
          // invert the normal scale. With no tangent-space map the clone
          // just breaks linked edits. Use the source index, never the name.
          const mat = node.material;
          if (!node.isMesh || !mat?.isMeshStandardMaterial || mat.normalMap || mat.clearcoatNormalMap) return;
          const index = parser.associations.get(mat)?.materials;
          if (!Number.isInteger(index)) return;
          const key = [index, mat.type, mat.vertexColors, mat.flatShading].join('/');
          if (shared.has(key)) node.material = shared.get(key);
          else shared.set(key, mat);
        });
      }
    },
    beforeRoot() {
      const { scenes, nodes, meshes, materials, textures, cameras } = parser.json;
      for (const list of [scenes, nodes, materials, textures, cameras]) list?.forEach(clean);
      for (const mesh of meshes || []) {
        clean(mesh);
        mesh.primitives?.forEach(clean);
      }
    },
  };
}

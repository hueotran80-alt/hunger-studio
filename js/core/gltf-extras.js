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
  'occtBrep', 'cadMeta', 'cadSource', 'cadSourceFormat', '_uvSeams', '_gltfDocument', '__proto__',
  'agentId', 'collectionId', 'collectionRenderable', 'collectionHoldout',
  '_baseEnvMapIntensity', '_lastGlobalEnvIntensity',
];

export function portableExtras(data) {
  const result = { ...data };
  for (const name of localFields) delete result[name];
  return result;
}

// Filter before Three copies extras into userData. Preserve user-defined
// properties (including nested properties), extensions and VRM plugin state.
export function studioExtrasPlugin(parser) {
  const clean = def => {
    if (def.extras && typeof def.extras === 'object') def.extras = portableExtras(def.extras);
  };
  return {
    name: 'StudioExtras',
    afterRoot({ scenes }) {
      // GLTFLoader represents each document scene as a Group. Keep this
      // provenance locally across WBS saves, independent of the file name.
      for (const scene of scenes || []) scene.userData._gltfDocument = true;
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

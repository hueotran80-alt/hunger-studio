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
      const shared = new Map();
      for (const scene of scenes || []) {
        scene.userData._gltfDocument = true;
        scene.traverse(node => {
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

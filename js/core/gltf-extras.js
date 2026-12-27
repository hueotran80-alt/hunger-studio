// A GLB transports the evaluated mesh. Editable stacks and their source
// geometry have a separate, typed codec in WBS. Never trust JSON as a live
// geometry, material, or LOD cache, even when importing older Studio exports.
const localFields = [
  'baseGeometry', 'modifierStack', 'stackRevision', 'meshDetailFactor',
  'autoLOD', '_autoLodGeoms', '_autoLodTier', '_origCastShadow',
  '__importedMaterial', '__originalMaterial', '__boolOrigMaterial',
  '_slotBuckets', '_allMatrices', '_detachedRigHelpers', 'vrm',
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
    beforeRoot() {
      const { scenes, nodes, meshes } = parser.json;
      scenes?.forEach(clean);
      nodes?.forEach(clean);
      for (const mesh of meshes || []) {
        clean(mesh);
        mesh.primitives?.forEach(clean);
      }
    },
  };
}

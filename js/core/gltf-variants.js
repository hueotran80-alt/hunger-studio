import { setVariantBinding, variantBinding } from './material-variants.js';

const key = 'KHR_materials_variants';
const check = condition => {
  if (!condition) throw new Error('Invalid material variant definition or missing resource.');
};
const list = value => Array.isArray(value) && value.length > 0;
const index = (i, items) => Number.isInteger(i) && i >= 0 && i < items.length;

function validateSet(set) {
  check(list(set?.variants) && set.variants.every(v => typeof v?.name === 'string'));
}
function validateMappings(set, mappings) {
  const used = new Set();
  check(list(mappings));
  for (const m of mappings) {
    check(list(m?.variants));
    for (const i of m.variants) {
      check(index(i,set.variants) && !used.has(i));
      used.add(i);
    }
  }
}

// GLTFLoader creates one renderable per primitive, even for a multi-primitive
// mesh. Use its associations and final material logic (normal handedness,
// vertex colours, flat shading) rather than resolving by mesh or material name.
export function loadVariants(parser) {
  return {
    name:key,
    async afterRoot({scenes}) {
      const doc = parser.json;
      const set = doc.extensions?.[key];
      if (set) validateSet(set);
      else check(!doc.extensionsUsed?.includes(key));
      const seen = new Set(), jobs = [];
      for (const scene of scenes) scene.traverse(node => {
        const ref = parser.associations.get(node);
        if (ref?.primitives == null || seen.has(node)) return;
        seen.add(node);
        const prim = doc.meshes[ref.meshes].primitives[ref.primitives];
        const ext = prim.extensions?.[key];
        if (!ext) return;
        check(set);
        validateMappings(set, ext.mappings);
        for (const mapping of ext.mappings) check(index(mapping.material,doc.materials || []));
        jobs.push({ node, prim, mappings:ext.mappings });
      });
      if (!jobs.length) return;
      const group = { variants:set.variants, required:doc.extensionsRequired?.includes(key) === true };
      for (const {node,prim,mappings} of jobs) {
        const resolved = [];
        for (const m of mappings) {
          let material = node.material;
          if (m.material !== prim.material) {
            const temp = { geometry:node.geometry, isPoints:node.isPoints, isLine:node.isLine,
              material:await parser.getDependency('material', m.material) };
            parser.assignFinalMaterial(temp);
            material = temp.material;
          }
          check(material?.isMaterial);
          resolved.push({...m, material});
        }
        setVariantBinding(node, group, resolved);
      }
    },
  };
}

export function exportVariants(writer) {
  const starts = new Map();
  return {
    async writeMesh(mesh, def) {
      const binding = variantBinding(mesh);
      if (!binding || writer.options.displayOnly) return;
      const {set, mappings} = binding;
      const root = writer.json.extensions ??= {};
      const {variants} = root[key] ??= {variants:[]};
      if (!starts.has(set)) {
        starts.set(set,variants.length);
        for (const variant of set.variants) variants.push(variant);
      }
      const offset = starts.get(set);
      const output = [];
      for (const m of mappings) {
        const material = await writer.processMaterialAsync(m.material, mesh.geometry);
        check(Number.isInteger(material));
        output.push({...m, material, variants:m.variants.map(i => i+offset)});
      }
      for (const prim of def.primitives) (prim.extensions ??= {})[key] = { mappings:output };
      writer.extensionsUsed[key] = true;
      if (set.required) writer.extensionsRequired[key] = true;
    },
  };
}

// One WBS resource table, including alternate-only textures. Three's regular
// material serializers already share texture/image UUIDs across materials.
export function serializeVariants(root, graph) {
  let meta;
  const groups = new Map(), bindings = [];
  root.traverse(node => {
    const binding = variantBinding(node);
    if (!binding) return;
    if (!meta) {
      meta = {};
      for (const key of ['materials','textures','images']) {
        meta[key] = Object.fromEntries((graph[key] || []).map(def => [def.uuid, def]));
      }
    }
    if (!groups.has(binding.set)) groups.set(binding.set,groups.size);
    const mappings = binding.mappings.map(({material, ...m}) => {
      if (!Object.hasOwn(meta.materials, material.uuid)) {
        meta.materials[material.uuid] = material.toJSON(meta);
      }
      return {...m, material:material.uuid};
    });
    bindings.push({node:node.uuid, group:groups.get(binding.set), mappings});
  });
  if (meta) {
    graph.studioVariants = {groups:[...groups.keys()], bindings};
    for (const [key,defs] of Object.entries(meta)) graph[key] = Object.values(defs);
  }
  return graph;
}

export function restoreVariants(root, table, materials) {
  if (table === undefined) return;
  check(list(table?.groups) && list(table.bindings));
  const nodes = new Map();
  root.traverse(node => nodes.set(node.uuid,node));
  for (const group of table.groups) validateSet(group);
  for (const binding of table.bindings) {
    const node = nodes.get(binding?.node);
    check((node?.isMesh || node?.isPoints || node?.isLine) && !variantBinding(node));
    check(index(binding.group,table.groups));
    const group = table.groups[binding.group];
    validateMappings(group, binding.mappings);
    const mappings = binding.mappings.map(m => {
      check(typeof m.material === 'string' && Object.hasOwn(materials, m.material));
      const material = materials[m.material];
      check(material?.isMaterial);
      return {...m, material};
    });
    setVariantBinding(node, group, mappings);
  }
}

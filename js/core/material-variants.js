// A binding belongs to a primitive, not a material or geometry. None of
// these live references or file-local indices belong in portable extras.
const bindings = new WeakMap();

export const variantBinding = node => bindings.get(node);

export function setVariantBinding(node, set, mappings) {
  bindings.set(node, { set, mappings });
}

export function variantMaterials(node) {
  return bindings.get(node)?.mappings.map(m => m.material) ?? [];
}

// Used by duplication and detached export snapshots. Preserve sharing between
// a default material and a variant that points at the very same material.
export function copyVariants(source, target, copy) {
  const binding = bindings.get(source);
  if (!binding) return;
  setVariantBinding(target, binding.set, binding.mappings.map(m => ({
    ...m, material: copy(m.material),
  })));
}

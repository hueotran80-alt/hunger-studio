// Only run on tier construction. Never walk attribute buffers per frame.
export function isLiveGeometry(g) {
  return g?.isBufferGeometry === true && typeof g.getAttribute === 'function'
    && typeof g.clone === 'function' && typeof g.dispose === 'function';
}

export function checkLodGeometry(g) {
  const p = isLiveGeometry(g) && g.getAttribute('position');
  const index = g?.index;
  if (!p || p.itemSize !== 3 || !Number.isInteger(p.count) || p.count < 3 ||
      (index ? index.itemSize !== 1 || index.count < 3 || index.count % 3 !== 0 : p.count % 3 !== 0)) {
    throw new Error('Invalid LOD triangle geometry');
  }
  for (let i = 0; i < p.count; i++) {
    if (!Number.isFinite(p.getX(i)) || !Number.isFinite(p.getY(i)) || !Number.isFinite(p.getZ(i))) {
      throw new Error('Invalid LOD vertex position');
    }
  }
  if (index) for (let i = 0; i < index.count; i++) {
    const v = index.getX(i);
    if (!Number.isInteger(v) || v < 0 || v >= p.count) throw new Error('Invalid LOD triangle index');
  }
  return g;
}

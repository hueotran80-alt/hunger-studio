// Worker only. XCAF owns labels. Shape handles received from OCCT remain
// caller-owned and must be released, including on aborted imports.
const origin = { x:0, y:0, z:0 };
// XCAF placements exist on occurrences, not on free assembly labels.
// Use a named document frame only for a displaced top-level assembly.
const documentFrame = 'Hunger Studio - STEP placement frame v1';

export function makeSolid(kernel, source, primitive) {
  const shape = source.brep ? kernel.fromBREP(source.brep) : primitive(kernel, source.primitive, source.params);
  if (!source.matrix) return shape;
  try {
    return source.affine
      ? kernel.generalTransform(shape,source.matrix)
      : kernel.transform(shape,source.matrix);
  } finally {
    kernel.release(shape);
  }
}

export function writeAssembly(kernel, payload, primitive) {
  const doc = kernel.createXCAFDocument();
  const labels = [];
  function write(node) {
    if (!node.children) return labels[node.prototype];
    const compound = kernel.makeCompound([]);
    let parent;
    try {
      parent = doc.addShape(compound, { name:node.name, assembly:true });
    } finally {
      kernel.release(compound);
    }
    for (const child of node.children) {
      doc.addReference(parent, write(child), { name:child.name, matrix:child.matrix });
    }
    return parent;
  }
  try {
    doc.setLengthUnit('mm');
    for (const source of payload.prototypes) {
      const shape = makeSolid(kernel, source, primitive);
      let mm;
      try {
        mm = kernel.scale(shape,origin,1000);
        labels.push(doc.addShape(mm, { name:source.name, color:source.color }));
      } finally {
        kernel.release(shape);
        if (mm != null) kernel.release(mm);
      }
    }
    const tree = payload.tree;
    const placed = tree.children && tree.matrix?.some((x,i) => x !== (i%5 === 0 ? 1 : 0));
    write(placed ? {name:documentFrame, children:[tree]} : tree);
    return doc.exportSTEP({ unit:payload.unit || 'MM', schema:payload.schema || 'AP214' });
  } finally {
    doc.close();
  }
}

export function readAssembly(kernel, payload, tessellate) {
  const data = typeof payload.data === 'string' ? payload.data : new TextDecoder().decode(payload.data);
  const doc = kernel.importXCAFFromSTEP(data);
  const labels = new Map(), shapes = new Map(), parts = [], transfer = [];
  function info(label) {
    if (!labels.has(label)) labels.set(label,doc.getLabelInfo(label));
    return labels.get(label);
  }
  const visiting = new Set();
  let count = 0;
  function read(label) {
    if (++count > 100000 || visiting.size > 128) throw new Error('STEP assembly exceeds the supported tree size.');
    const occurrence = info(label);
    const id = occurrence.isComponent ? doc.getReferredLabel(label) : label;
    const source = info(id);
    const { matrix, name, color } = {
      matrix:occurrence.isComponent ? doc.getLocation(label) : null,
      name:occurrence.name || source.name,
      color:occurrence.hasColor ? occurrence.color : source.hasColor ? source.color : null,
    };
    if (matrix) for (const i of [3,7,11]) matrix[i] *= 0.001;
    if (source.isAssembly) {
      if (visiting.has(id)) throw new Error('Circular STEP assembly.');
      visiting.add(id);
      const children = doc.getChildren(id).map(read);
      visiting.delete(id);
      return { name, matrix, color, children };
    }
    if (!shapes.has(id)) {
      if (source.shapeHandle == null) throw new Error('STEP part has no geometry.');
      const metres = kernel.scale(source.shapeHandle, origin, 0.001);
      try {
        const tess = tessellate(kernel, metres, payload);
        if (!tess.positions.length || !tess.indices.length) throw new Error('STEP part has no tessellated faces.');
        for (const a of [tess.positions,tess.normals,tess.indices]) if (a?.buffer) transfer.push(a.buffer);
        shapes.set(id,parts.length);
        parts.push({ ...tess, name:source.name });
      } finally {
        kernel.release(metres);
      }
    }
    return { name, matrix, color, prototype:shapes.get(id) };
  }
  try {
    let roots = doc.getRoots().map(read);
    const frame = roots[0];
    if (roots.length===1 && frame.name===documentFrame && frame.children?.length===1 &&
        frame.children[0].children && frame.children[0].matrix && !frame.color && !frame.matrix) {
      roots = frame.children;
    }
    if (!parts.length) throw new Error('STEP has no supported solids.');
    return { roots, parts, transfer };
  } finally {
    for (const l of labels.values()) if (l.shapeHandle != null) kernel.release(l.shapeHandle);
    doc.close();
  }
}

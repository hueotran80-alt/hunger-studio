/**
 * CPU-side retained history payload. Both replay faces count,
 * even when one is live; moving Undo <-> Redo does not change the budget.
 * This is not a JS heap or GPU measurement. Decoded images without accessible
 * pixels are estimated at RGBA8; renderer allocations are not charged.
 */
export function visitTypedHistoryBuffer(value, visit) {
  if (ArrayBuffer.isView(value)) visit(value.buffer, value.buffer.byteLength);
}

export function visitGeometryHistoryBuffers(geometry, visit) {
  if (!geometry) return;
  const attribute = attr => visitTypedHistoryBuffer(attr?.data?.array || attr?.array, visit);
  attribute(geometry.index);
  for (const attr of Object.values(geometry.attributes || {})) attribute(attr);
  for (const attrs of Object.values(geometry.morphAttributes || {})) {
    for (const attr of attrs) attribute(attr);
  }
}

export function commandGeometrySnapshots(command) {
  const out = [command.oldGeometry, command.newGeometry, command.before?.geometry, command.after?.geometry,
    command.before?.baseGeometry, command.after?.baseGeometry];
  if (Array.isArray(command.oldGeometries)) out.push(...command.oldGeometries);
  if (Array.isArray(command.newGeometries)) out.push(...command.newGeometries);
  return out;
}

export function visitGeometrySnapshotBuffers(command, visit) {
  for (const geometry of commandGeometrySnapshots(command)) visitGeometryHistoryBuffers(geometry, visit);
}

// Eviction and liveness use flat holders. A material edit owns both replay
// faces but does not retain a snapshot of viewport shading or mesh geometry.
export function materialHistoryResources(sm, before, after) {
  const holders = { oldMaterials: before.flat().filter(Boolean), newMaterials: after.flat().filter(Boolean) };
  return { ...holders, visitRetainedResources: visit => visitObjectHistoryResources(sm, holders, visit) };
}

export function visitObjectHistoryResources(sm, command, visit, states = []) {
  const nodes = new Set();
  const geometries = new Set();
  const materials = new Set();
  const textures = new Set();
  const clips = new Set();
  const snapshots = new Set();
  const first = (seen, value) => {
    if (!value || seen.has(value)) return false;
    seen.add(value);
    return true;
  };
  const buffer = value => visitTypedHistoryBuffer(value, visit);
  const attribute = attr => buffer(attr?.data?.array || attr?.array);
  const geometry = value => {
    if (first(geometries, value)) visitGeometryHistoryBuffers(value, visit);
  };
  const image = (value, compressed) => {
    if (!value) return;
    if (Array.isArray(value)) {
      for (const face of value) image(face?.isTexture ? face.image : face, compressed);
    } else if (ArrayBuffer.isView(value.data)) {
      buffer(value.data);
    } else if (!compressed) {
      const width = value.naturalWidth || value.videoWidth || value.width;
      const height = value.naturalHeight || value.videoHeight || value.height;
      visit(value, width * height * (value.depth || 1) * 4);
    }
  };
  const texture = value => {
    if (!first(textures, value)) return;
    image(value.image, value.isCompressedTexture);
    for (const mip of value.mipmaps || []) image(mip, value.isCompressedTexture);
  };
  const material = value => {
    if (first(materials, value)) sm._forEachMaterialTexture(value, texture);
  };
  const clip = value => {
    if (!first(clips, value)) return;
    for (const track of value.tracks || []) {
      buffer(track.times);
      buffer(track.values);
    }
  };
  const skeleton = value => {
    buffer(value?.boneMatrices);
    texture(value?.boneTexture);
  };
  const node = value => {
    if (!first(nodes, value)) return;
    geometry(value.geometry);
    geometry(value.userData?.baseGeometry);
    attribute(value.instanceMatrix);
    attribute(value.instanceColor);
    texture(value.morphTexture);
    skeleton(value.skeleton);
    skeleton(value.userData?.skeleton);
    const rig = value.userData?._detachedRigState;
    skeleton(rig?.activeSkeleton);
    skeleton(rig?.editSkeleton);
    sm._forEachNodeMaterial(value, material);
    for (const animation of value.animations || []) clip(animation);
    clip(value.userData?._detachedStudioState?.currentAction?.getClip?.());
  };
  // Approximate saved key/pose metadata by number/string payload, excluding
  // VM object overhead. Its binary clip buffers are deduplicated separately.
  const snapshotBytes = value => {
    if (typeof value === 'number') return 8;
    if (typeof value === 'boolean') return 1;
    if (typeof value === 'string') return value.length * 2;
    if (!value || typeof value !== 'object' || !first(snapshots, value)) return 0;
    if (ArrayBuffer.isView(value)) { buffer(value); return 0; }
    if (value.isObject3D || value.isTexture || value.isMaterial) return 0;
    return Object.values(value).reduce((n, item) => n + snapshotBytes(item), 0);
  };
  const trackSnapshot = track => {
    const { clip: trackClip, ...keys } = track;
    clip(trackClip);
    visit(track, snapshotBytes(keys));
  };
  sm._forEachCommandSubjectNode(command, node);
  for (const value of command.oldMaterials || []) material(value);
  for (const value of command.newMaterials || []) material(value);
  for (const track of command.timelineTracks || []) trackSnapshot(track);
  for (const entry of command.entries || []) {
    for (const track of entry.timelineTracks || []) trackSnapshot(track);
  }
  for (const state of states) {
    if (!state) continue;
    state.helper?.traverse(node);
    clip(state.action?.getClip?.());
    for (const tree of state.trees) {
      for (const track of tree.tracks) trackSnapshot(track);
      for (const record of tree.nodes) {
        if (record.pose) visit(record.pose, snapshotBytes(record.pose));
        if (record.playback) visit(record.playback, snapshotBytes(record.playback));
      }
    }
  }
}

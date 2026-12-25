/**
 * Pure BSP Tree & Corner-Drag Gesture Engine for WorkspaceAreaManager.
 * Zero DOM / Three.js dependencies. Enforces collision-proof node IDs across
 * restore/import/split/swap/join operations (P1-02).
 * File: js/ui/area-bsp.js
 */

export const EDITOR_TYPES = [
  { id: 'viewport3d', label: '3D Viewport', short: '3D View' },
  { id: 'uv-editor', label: 'UV Editor', short: 'UV' },
  { id: 'timeline', label: 'Timeline', short: 'Timeline' },
  { id: 'graph-editor', label: 'Graph Editor', short: 'Graph' },
  { id: 'scripting', label: 'Scripting (DSL)', short: 'Script' },
  { id: 'materials', label: 'PBR Materials', short: 'Materials' },
  { id: 'shader-editor', label: 'Shader Node Editor', short: 'Shader' },
  { id: 'asset-browser', label: 'Asset Browser', short: 'Assets' },
  { id: 'physics', label: 'Physics (Rapier)', short: 'Physics' },
  { id: 'outliner', label: 'Outliner', short: 'Outliner' },
  { id: 'inspector', label: 'Properties', short: 'Props' },
];

export const VIEWPORT_PRESET_OPTIONS = [
  { id: 'persp', label: 'Persp' },
  { id: 'front', label: 'Front' },
  { id: 'back', label: 'Back' },
  { id: 'right', label: 'Right' },
  { id: 'left', label: 'Left' },
  { id: 'top', label: 'Top' },
  { id: 'bottom', label: 'Bottom' },
  { id: 'camera', label: 'Camera' },
];

let _nextIdCounter = 1;

/** Collects every node ID (both splits and leaves) currently present in `root`. */
export function collectNodeIds(root, out = new Set()) {
  if (!root || typeof root !== 'object') return out;
  if (typeof root.id === 'string' && root.id) out.add(root.id);
  if (root.type === 'split') {
    collectNodeIds(root.a, out);
    collectNodeIds(root.b, out);
  }
  return out;
}

/**
 * Advances `_nextIdCounter` strictly past any numeric suffix in `root` so
 * subsequent splits/restores can never collide with restored IDs (P1-02).
 */
export function syncIdCounterFromTree(root) {
  const ids = collectNodeIds(root);
  let maxNum = _nextIdCounter - 1;
  for (const id of ids) {
    const m = /-(\d+)$/.exec(id);
    if (m) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n > maxNum) maxNum = n;
    }
  }
  _nextIdCounter = Math.max(_nextIdCounter, maxNum + 1);
  return _nextIdCounter;
}

/** Collision-proof ID generator checked against `usedIds` (optional Set). */
export function generateUniqueId(prefix = 'area', usedIds = null) {
  let candidate;
  do {
    candidate = `${prefix}-${_nextIdCounter++}`;
  } while (usedIds && usedIds.has(candidate));
  if (usedIds) usedIds.add(candidate);
  return candidate;
}

export function clampRatio(ratio, min = 0.12, max = 0.88) {
  const n = Number(ratio);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(min, Math.min(max, n));
}

export function createLeafArea(options = {}, usedIds = null) {
  const explicit = typeof options.id === 'string' && options.id.trim() ? options.id.trim() : null;
  const id = explicit && (!usedIds || !usedIds.has(explicit))
    ? explicit
    : generateUniqueId('area', usedIds);
  if (usedIds) usedIds.add(id);
  return {
    id,
    type: 'leaf',
    editorType: options.editorType || 'viewport3d',
    cameraPreset: options.cameraPreset || 'persp',
    shadingMode: options.shadingMode || 'inherit',
    showGrid: options.showGrid !== false,
    showGizmo: options.showGizmo !== false,
    label: options.label || null,
  };
}

export function cloneAreaTree(node) {
  if (!node) return null;
  if (node.type === 'leaf') return { ...node };
  return {
    id: node.id,
    type: 'split',
    direction: node.direction,
    ratio: node.ratio,
    a: cloneAreaTree(node.a),
    b: cloneAreaTree(node.b),
  };
}

export function findLeafNode(root, leafId) {
  if (!root) return null;
  if (root.type === 'leaf') return root.id === leafId ? root : null;
  return findLeafNode(root.a, leafId) || findLeafNode(root.b, leafId);
}

export function listLeafNodes(root, out = []) {
  if (!root) return out;
  if (root.type === 'leaf') {
    out.push(root);
    return out;
  }
  listLeafNodes(root.a, out);
  listLeafNodes(root.b, out);
  return out;
}

export function computeNormalizedRects(root, box = { x: 0, y: 0, w: 1, h: 1 }, out = new Map()) {
  if (!root) return out;
  if (root.type === 'leaf') {
    out.set(root.id, { x: box.x, y: box.y, w: box.w, h: box.h, right: box.x + box.w, bottom: box.y + box.h });
    return out;
  }
  const r = clampRatio(root.ratio);
  if (root.direction === 'vertical') {
    const wA = box.w * r;
    computeNormalizedRects(root.a, { x: box.x, y: box.y, w: wA, h: box.h }, out);
    computeNormalizedRects(root.b, { x: box.x + wA, y: box.y, w: box.w - wA, h: box.h }, out);
  } else {
    const hA = box.h * r;
    computeNormalizedRects(root.a, { x: box.x, y: box.y, w: box.w, h: hA }, out);
    computeNormalizedRects(root.b, { x: box.x, y: box.y + hA, w: box.w, h: box.h - hA }, out);
  }
  return out;
}

/**
 * Splits `leafId` in the BSP tree into a vertical (Left|Right) or horizontal (Top|Bottom) split.
 * Always checks existing node IDs in `root` so generated leaf/split IDs are strictly unique.
 */
export function splitLeafInTree(root, leafId, direction = 'vertical', ratio = 0.5, insertNewFirst = false, newLeafOptions = {}) {
  if (!root) return null;
  const dir = direction === 'horizontal' ? 'horizontal' : 'vertical';
  const clamped = clampRatio(ratio);
  syncIdCounterFromTree(root);
  const usedIds = collectNodeIds(root);

  function walk(node) {
    if (node.type === 'leaf') {
      if (node.id !== leafId) return { node, newLeaf: null };
      const newLeaf = createLeafArea({
        editorType: newLeafOptions.editorType || node.editorType || 'viewport3d',
        cameraPreset: newLeafOptions.cameraPreset || node.cameraPreset || 'persp',
        shadingMode: newLeafOptions.shadingMode || node.shadingMode || 'inherit',
        showGrid: node.showGrid,
        showGizmo: node.showGizmo,
        ...newLeafOptions,
      }, usedIds);
      const splitNode = {
        id: generateUniqueId('split', usedIds),
        type: 'split',
        direction: dir,
        ratio: clamped,
        a: insertNewFirst ? newLeaf : node,
        b: insertNewFirst ? node : newLeaf,
      };
      return { node: splitNode, newLeaf };
    }
    const leftRes = walk(node.a);
    if (leftRes.newLeaf) {
      return { node: { ...node, a: leftRes.node }, newLeaf: leftRes.newLeaf };
    }
    const rightRes = walk(node.b);
    if (rightRes.newLeaf) {
      return { node: { ...node, b: rightRes.node }, newLeaf: rightRes.newLeaf };
    }
    return { node, newLeaf: null };
  }

  return walk(root);
}

function findPathToLeaf(root, leafId, path = []) {
  if (!root) return null;
  if (root.type === 'leaf') return root.id === leafId ? path : null;
  const left = findPathToLeaf(root.a, leafId, [...path, { node: root, branch: 'a' }]);
  if (left) return left;
  return findPathToLeaf(root.b, leafId, [...path, { node: root, branch: 'b' }]);
}

export function canJoinLeaves(root, leafAId, leafBId, eps = 1e-4) {
  if (!root || !leafAId || !leafBId || leafAId === leafBId) return null;
  const rects = computeNormalizedRects(root);
  const ra = rects.get(leafAId);
  const rb = rects.get(leafBId);
  if (!ra || !rb) return null;

  const sameY = Math.abs(ra.y - rb.y) < eps && Math.abs(ra.bottom - rb.bottom) < eps;
  if (sameY && Math.abs(ra.right - rb.x) < eps) return { direction: 'vertical', order: 'ab' };
  if (sameY && Math.abs(rb.right - ra.x) < eps) return { direction: 'vertical', order: 'ba' };

  const sameX = Math.abs(ra.x - rb.x) < eps && Math.abs(ra.right - rb.right) < eps;
  if (sameX && Math.abs(ra.bottom - rb.y) < eps) return { direction: 'horizontal', order: 'ab' };
  if (sameX && Math.abs(rb.bottom - ra.y) < eps) return { direction: 'horizontal', order: 'ba' };
  return null;
}

export function joinLeavesInTree(root, keepLeafId, removeLeafId) {
  if (!root || root.type === 'leaf') return null;
  const rel = canJoinLeaves(root, keepLeafId, removeLeafId);
  if (!rel) return null;

  const rects = computeNormalizedRects(root);
  const pathKeep = findPathToLeaf(root, keepLeafId);
  const pathRem = findPathToLeaf(root, removeLeafId);
  if (!pathKeep || !pathRem) return null;

  let lcaIdx = 0;
  while (
    lcaIdx < pathKeep.length &&
    lcaIdx < pathRem.length &&
    pathKeep[lcaIdx].node === pathRem[lcaIdx].node
  ) {
    lcaIdx++;
  }
  const lcaIndex = lcaIdx - 1;
  if (lcaIndex < 0) return null;

  const lcaEntry = pathKeep[lcaIndex];
  const lcaNode = lcaEntry.node;
  const keepNode = findLeafNode(root, keepLeafId);
  if (!keepNode) return null;

  const keepDirect = lcaIndex === pathKeep.length - 1;
  const remDirect = lcaIndex === pathRem.length - 1;
  if (keepDirect && remDirect) {
    return replaceNodeInTree(root, lcaNode.id, keepNode);
  }

  if (lcaNode.direction === rel.direction) {
    const rKeep = rects.get(keepLeafId);
    const rRem = rects.get(removeLeafId);
    const axisSpan = rel.direction === 'vertical' ? 'w' : 'h';
    const lcaTotal =
      computeSubtreeSpan(lcaNode.a, rects, axisSpan) +
      computeSubtreeSpan(lcaNode.b, rects, axisSpan);

    if (keepDirect && !remDirect) {
      const remParent = pathRem[pathRem.length - 1].node;
      const remBranch = pathRem[pathRem.length - 1].branch;
      const remSibling = remBranch === 'a' ? remParent.b : remParent.a;
      let nextRoot = replaceNodeInTree(root, remParent.id, remSibling);
      const mergedSpan = rKeep[axisSpan] + rRem[axisSpan];
      const nextRatio = clampRatio(mergedSpan / lcaTotal, 0.05, 0.95);
      nextRoot = updateSplitRatio(nextRoot, lcaNode.id, lcaEntry.branch === 'a' ? nextRatio : 1 - nextRatio);
      return nextRoot;
    }

    if (!keepDirect && remDirect) {
      const keepParent = pathKeep[pathKeep.length - 1].node;
      const keepBranch = pathKeep[pathKeep.length - 1].branch;
      const keepSibling = keepBranch === 'a' ? keepParent.b : keepParent.a;
      const remBranch = pathRem[pathRem.length - 1].branch;
      let nextRoot = replaceChildOnSplit(root, lcaNode.id, remBranch, keepNode);
      nextRoot = replaceNodeInTree(nextRoot, keepParent.id, keepSibling);
      const mergedSpan = rKeep[axisSpan] + rRem[axisSpan];
      const remainingOnKeepSide = Math.max(0.05, lcaTotal - mergedSpan);
      const lcaNextRatio = remBranch === 'a'
        ? clampRatio(mergedSpan / lcaTotal, 0.05, 0.95)
        : clampRatio(remainingOnKeepSide / lcaTotal, 0.05, 0.95);
      nextRoot = updateSplitRatio(nextRoot, lcaNode.id, lcaNextRatio);
      return nextRoot;
    }

    if (!keepDirect && !remDirect && pathRem.length === lcaIndex + 2 && pathKeep.length === lcaIndex + 2) {
      const keepParent = pathKeep[pathKeep.length - 1].node;
      const keepBranch = pathKeep[pathKeep.length - 1].branch;
      const remParent = pathRem[pathRem.length - 1].node;
      const remBranch = pathRem[pathRem.length - 1].branch;
      if (keepParent.direction === rel.direction && remParent.direction === rel.direction) {
        const remSibling = remBranch === 'a' ? remParent.b : remParent.a;
        const keepSpanOld = computeSubtreeSpan(keepParent, rects, axisSpan);
        const keepSpanNew = keepSpanOld + rRem[axisSpan];
        const keepOther = keepBranch === 'a' ? keepParent.b : keepParent.a;
        const keepOtherSpan = computeSubtreeSpan(keepOther, rects, axisSpan);
        const newKeepParentRatio = keepBranch === 'a'
          ? clampRatio((keepSpanNew - keepOtherSpan) / Math.max(1e-6, keepSpanNew), 0.05, 0.95)
          : clampRatio(keepOtherSpan / Math.max(1e-6, keepSpanNew), 0.05, 0.95);
        let nextRoot = replaceNodeInTree(root, remParent.id, remSibling);
        nextRoot = updateSplitRatio(nextRoot, keepParent.id, newKeepParentRatio);
        const nextLcaRatio = lcaEntry.branch === 'a'
          ? clampRatio(keepSpanNew / Math.max(1e-6, lcaTotal), 0.05, 0.95)
          : clampRatio((lcaTotal - keepSpanNew) / Math.max(1e-6, lcaTotal), 0.05, 0.95);
        nextRoot = updateSplitRatio(nextRoot, lcaNode.id, nextLcaRatio);
        return nextRoot;
      }
    }
  }

  if (!keepDirect && !remDirect && pathKeep.length === lcaIndex + 2 && pathRem.length === lcaIndex + 2) {
    const keepEntry = pathKeep[pathKeep.length - 1];
    const remEntry = pathRem[pathRem.length - 1];
    const keepParent = keepEntry.node;
    const remParent = remEntry.node;
    if (
      lcaNode.direction === rel.direction &&
      keepParent.direction !== lcaNode.direction &&
      remParent.direction === keepParent.direction &&
      keepEntry.branch === remEntry.branch &&
      Math.abs(keepParent.ratio - remParent.ratio) < 1e-3
    ) {
      const keepOther = keepEntry.branch === 'a' ? keepParent.b : keepParent.a;
      const remOther = remEntry.branch === 'a' ? remParent.b : remParent.a;
      const leftOther = lcaEntry.branch === 'a' ? keepOther : remOther;
      const rightOther = lcaEntry.branch === 'a' ? remOther : keepOther;
      const pairedOther = {
        type: 'split',
        id: remParent.id,
        direction: lcaNode.direction,
        ratio: lcaNode.ratio,
        a: leftOther,
        b: rightOther,
      };
      const restructured = keepEntry.branch === 'a'
        ? { type: 'split', id: lcaNode.id, direction: keepParent.direction, ratio: keepParent.ratio, a: keepNode, b: pairedOther }
        : { type: 'split', id: lcaNode.id, direction: keepParent.direction, ratio: keepParent.ratio, a: pairedOther, b: keepNode };
      return replaceNodeInTree(root, lcaNode.id, restructured);
    }
  }

  return null;
}

function computeSubtreeSpan(node, rects, axisSpan) {
  if (node.type === 'leaf') return rects.get(node.id)?.[axisSpan] || 0;
  const leaves = listLeafNodes(node);
  if (node.direction === (axisSpan === 'w' ? 'vertical' : 'horizontal')) {
    return computeSubtreeSpan(node.a, rects, axisSpan) + computeSubtreeSpan(node.b, rects, axisSpan);
  }
  return rects.get(leaves[0]?.id)?.[axisSpan] || 0;
}

function replaceNodeInTree(root, targetId, replacement) {
  if (!root) return root;
  if (root.id === targetId) return replacement;
  if (root.type === 'leaf') return root;
  return {
    ...root,
    a: replaceNodeInTree(root.a, targetId, replacement),
    b: replaceNodeInTree(root.b, targetId, replacement),
  };
}

function replaceChildOnSplit(root, splitId, branch, replacement) {
  if (!root || root.type === 'leaf') return root;
  if (root.id === splitId) {
    return branch === 'a' ? { ...root, a: replacement } : { ...root, b: replacement };
  }
  return {
    ...root,
    a: replaceChildOnSplit(root.a, splitId, branch, replacement),
    b: replaceChildOnSplit(root.b, splitId, branch, replacement),
  };
}

export function updateSplitRatio(root, splitId, nextRatio) {
  if (!root || root.type === 'leaf') return root;
  const clamped = clampRatio(nextRatio, 0.08, 0.92);
  if (root.id === splitId) return { ...root, ratio: clamped };
  return {
    ...root,
    a: updateSplitRatio(root.a, splitId, clamped),
    b: updateSplitRatio(root.b, splitId, clamped),
  };
}

export function swapLeavesInTree(root, idA, idB) {
  if (!root || !idA || !idB || idA === idB) return root;
  const leafA = findLeafNode(root, idA);
  const leafB = findLeafNode(root, idB);
  if (!leafA || !leafB) return root;

  function walk(node) {
    if (node.type === 'leaf') {
      if (node.id === idA) return leafB;
      if (node.id === idB) return leafA;
      return node;
    }
    return { ...node, a: walk(node.a), b: walk(node.b) };
  }
  return walk(root);
}

export function classifyCornerDrag({
  root,
  sourceLeafId,
  corner,
  startX,
  startY,
  curX,
  curY,
  domRects,
  bottomDockRect = null,
  threshold = 16,
}) {
  const dx = curX - startX;
  const dy = curY - startY;
  if (Math.hypot(dx, dy) < threshold) return { action: 'none' };

  const srcRect = domRects.get(sourceLeafId);
  if (!srcRect) return { action: 'none' };

  const pad = 6;
  const insideSource =
    curX >= srcRect.left - pad &&
    curX <= srcRect.right + pad &&
    curY >= srcRect.top - pad &&
    curY <= srcRect.bottom + pad;

  if (!insideSource) {
    for (const [candidateId, candRect] of domRects.entries()) {
      if (candidateId === sourceLeafId) continue;
      if (
        curX >= candRect.left &&
        curX <= candRect.right &&
        curY >= candRect.top &&
        curY <= candRect.bottom
      ) {
        const rel = canJoinLeaves(root, sourceLeafId, candidateId);
        if (rel) {
          let arrow = 'right';
          if (rel.direction === 'vertical') {
            arrow = candRect.left >= srcRect.right - 6 ? 'right' : 'left';
          } else {
            arrow = candRect.top >= srcRect.bottom - 6 ? 'down' : 'up';
          }
          return { action: 'join', keepLeafId: sourceLeafId, removeLeafId: candidateId, arrow };
        }
      }
    }

    if (
      bottomDockRect &&
      bottomDockRect.height > 20 &&
      (corner === 'bl' || corner === 'br') &&
      curY > srcRect.bottom + 14 &&
      curY >= bottomDockRect.top &&
      curX >= bottomDockRect.left &&
      curX <= bottomDockRect.right
    ) {
      return { action: 'close-bottom-dock', arrow: 'down' };
    }
  }

  const horizIntent = Math.abs(dx) >= Math.abs(dy);
  if (horizIntent) {
    const ratio = clampRatio((curX - srcRect.left) / Math.max(1, srcRect.width));
    const insertNewFirst = corner === 'tl' || corner === 'bl';
    return {
      action: 'split',
      leafId: sourceLeafId,
      direction: 'vertical',
      ratio,
      insertNewFirst,
      guidePos: srcRect.left + srcRect.width * ratio,
    };
  }

  const ratio = clampRatio((curY - srcRect.top) / Math.max(1, srcRect.height));
  const insertNewFirst = corner === 'tl' || corner === 'tr';
  return {
    action: 'split',
    leafId: sourceLeafId,
    direction: 'horizontal',
    ratio,
    insertNewFirst,
    guidePos: srcRect.top + srcRect.height * ratio,
  };
}

export function findFirstJoinableNeighbor(root, leafId) {
  const leaves = listLeafNodes(root);
  for (const other of leaves) {
    if (other.id !== leafId && canJoinLeaves(root, leafId, other.id)) {
      return other.id;
    }
  }
  return null;
}

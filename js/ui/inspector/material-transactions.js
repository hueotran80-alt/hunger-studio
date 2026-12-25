/**
 * Inspector Material Transactions, Texture Lifecycle & Clay Handlers.
 * Split from material-pbr-controls.js to stay <= 500 lines (Track 5.3 Wave 2).
 */
import * as THREE from 'three';
import { textureLeaseRegistry } from '../../render/texture-lease-registry.js';

export const TEX_SLOTS = ['map', 'alphaMap', 'normalMap', 'roughnessMap'];

export function bindClayHandlers(ctx) {
  const { insp, card, targetMesh, matSlotIdx } = ctx;
  const mat = ctx.getMat();

  const btnNew = card.body.querySelector('#btn-create-mat');
  if (btnNew) {
    btnNew.addEventListener('click', () => {
      const prevSlotMat = mat;
      const fresh = new THREE.MeshStandardMaterial({
        name: `${targetMesh.name || 'Object'}_Material`,
        color: 0xd2d5da,
        roughness: 0.45,
        metalness: 0.1,
        flatShading: false,
      });
      fresh.userData = { isDefaultClay: false };
      const setSlotMat = (m) => {
        if (Array.isArray(targetMesh.material)) targetMesh.material[matSlotIdx] = m;
        else targetMesh.material = m;
      };
      setSlotMat(fresh);
      if (insp.sceneManager?.recordExecutedCommand) {
        const sm = insp.sceneManager;
        sm.recordExecutedCommand({
          description: 'Create PBR Material',
          oldMaterial: prevSlotMat,
          newMaterial: fresh,
          execute() { setSlotMat(fresh); sm.requestRender?.(); sm.emit?.('sceneChanged', { source: 'inspector:createMat' }); },
          undo() { setSlotMat(prevSlotMat); sm.requestRender?.(); sm.emit?.('sceneChanged', { source: 'inspector:createMat:undo' }); },
          dispose(activeCtx = null) {
            for (const m of [prevSlotMat, fresh]) {
              if (!m || activeCtx?.disposedMats?.has(m)) continue;
              if (!sm._isMaterialLive?.(m)) sm.disposeMaterial?.(m, null, activeCtx);
            }
          },
        });
      }
      insp.sceneManager?.requestRender?.();
      insp.render();
    });
  }

  const toggleClayFlat = (nextFlat) => {
    if (!mat || mat.flatShading === nextFlat) return;
    const prevFlat = Boolean(mat.flatShading);
    const targetMat = mat;
    const sm = insp.sceneManager;
    const applyFlat = (val) => {
      targetMat.flatShading = val;
      targetMat.needsUpdate = true;
      targetMesh.geometry?.computeVertexNormals();
      sm?.requestRender?.();
    };
    applyFlat(nextFlat);
    sm?.recordExecutedCommand?.({
      description: nextFlat ? 'Shade Flat' : 'Shade Smooth',
      oldMaterial: targetMat,
      newMaterial: targetMat,
      execute() { applyFlat(nextFlat); sm?.emit?.('sceneChanged', { source: 'inspector:flatShading' }); },
      undo() { applyFlat(prevFlat); sm?.emit?.('sceneChanged', { source: 'inspector:flatShading:undo' }); },
    });
    insp.render();
  };

  card.body.querySelector('#btn-clay-flat')?.addEventListener('click', () => toggleClayFlat(true));
  card.body.querySelector('#btn-clay-smooth')?.addEventListener('click', () => toggleClayFlat(false));
  card.body.querySelector('#clay-wireframe')?.addEventListener('change', (e) => {
    if (!mat) return;
    const nextWire = Boolean(e.target.checked);
    const prevWire = Boolean(mat.wireframe);
    const targetMat = mat;
    const sm = insp.sceneManager;
    targetMat.wireframe = nextWire;
    sm?.requestRender?.();
    sm?.recordExecutedCommand?.({
      description: 'Clay Wireframe',
      oldMaterial: targetMat,
      newMaterial: targetMat,
      execute() { targetMat.wireframe = nextWire; sm?.requestRender?.(); },
      undo() { targetMat.wireframe = prevWire; sm?.requestRender?.(); },
    });
  });
  card.body.querySelector('#btn-restore-imported-mat-clay')?.addEventListener('click', () => {
    insp._restoreImportedMaterials(insp.targetObject);
  });
}

export function createMaterialTransactionContext(insp, targetMesh, matArray, matSlotIdx, initialMat) {
  let mat = initialMat;
  const smRef = insp.sceneManager;

  const isTexInLiveScene = (tex) => {
    if (!tex || !smRef?.rootContainer?.traverse) return false;
    let found = false;
    smRef.rootContainer.traverse((node) => {
      if (found || !node?.material) return;
      const list = Array.isArray(node.material) ? node.material : [node.material];
      for (const m of list) {
        if (!m) continue;
        for (const slot of TEX_SLOTS) {
          if (m[slot] === tex) { found = true; return; }
        }
      }
    });
    return found;
  };

  const safeDisposeTextures = (textures, activeCtx = null) => {
    if (!Array.isArray(textures) || textures.length === 0) return;
    const disposedTexSet = activeCtx?.disposedTexs || (activeCtx ? (activeCtx.disposedTexs = new Set()) : null);
    for (const tex of textures) {
      if (!tex || typeof tex.dispose !== 'function') continue;
      if (disposedTexSet?.has(tex)) continue;
      if (textureLeaseRegistry.isTextureOwned(tex)) continue;
      const orig = targetMesh.userData?.__importedMaterial;
      const origList = Array.isArray(orig) ? orig : (orig ? [orig] : []);
      if (origList.some((m) => m && TEX_SLOTS.some((s) => m[s] === tex))) continue;
      const slotMap = insp._preProceduralBackups?.get(targetMesh);
      let inBackup = false;
      if (slotMap) {
        for (const prev of slotMap.values()) {
          if (prev && TEX_SLOTS.some((s) => prev[s] === tex)) { inBackup = true; break; }
        }
      }
      if (inBackup) continue;
      if (!activeCtx?.clearingScene) {
        if (isTexInLiveScene(tex)) continue;
        if (smRef?._isTextureLiveInHistory?.(tex)) continue;
      }
      disposedTexSet?.add(tex);
      tex.dispose();
    }
  };

  const captureTexSlots = (m) => {
    const slots = {};
    for (const s of TEX_SLOTS) {
      const t = m[s] || null;
      slots[s] = t ? {
        tex: t,
        repeat: t.repeat ? [t.repeat.x, t.repeat.y] : null,
        offset: t.offset ? [t.offset.x, t.offset.y] : null,
        center: t.center ? [t.center.x, t.center.y] : null,
        rotation: t.rotation ?? 0,
        flipY: t.flipY,
        colorSpace: t.colorSpace,
      } : null;
    }
    return slots;
  };

  const collectSnapshotTextures = (snap) => {
    const out = [];
    if (!snap?.slots) return out;
    for (const s of TEX_SLOTS) {
      const t = snap.slots[s]?.tex;
      if (t && !out.includes(t)) out.push(t);
    }
    return out;
  };

  const captureMatState = () => {
    const m = mat;
    return {
      matRef: m,
      colorHex: m.color ? m.color.getHex() : null,
      isDefaultClay: Boolean(m.userData?.isDefaultClay),
      roughness: m.roughness,
      metalness: m.metalness,
      opacity: m.opacity,
      transparent: Boolean(m.transparent),
      alphaTest: m.alphaTest ?? 0,
      alphaHash: Boolean(m.alphaHash),
      depthWrite: m.depthWrite !== undefined ? Boolean(m.depthWrite) : true,
      normalScale: m.normalScale ? [m.normalScale.x, m.normalScale.y] : null,
      emissiveHex: m.emissive ? m.emissive.getHex() : null,
      emissiveIntensity: m.emissiveIntensity,
      envMapIntensity: m.envMapIntensity,
      wireframe: Boolean(m.wireframe),
      flatShading: Boolean(m.flatShading),
      side: m.side,
      transmission: m.transmission,
      ior: m.ior,
      thickness: m.thickness,
      thinWalled: Boolean(m.userData?.thinWalled),
      clearcoat: m.clearcoat,
      clearcoatRoughness: m.clearcoatRoughness,
      sheen: m.sheen,
      sheenRoughness: m.sheenRoughness,
      sheenColorHex: m.sheenColor ? m.sheenColor.getHex() : null,
      proceduralMap: m.userData?.proceduralMap ? { ...m.userData.proceduralMap } : null,
      slots: captureTexSlots(m),
    };
  };

  const restoreMatState = (snap) => {
    if (!snap?.matRef) return;
    const m = snap.matRef;
    if (targetMesh) {
      if (Array.isArray(targetMesh.material)) {
        if (targetMesh.material[matSlotIdx] !== m) targetMesh.material[matSlotIdx] = m;
      } else if (targetMesh.material !== m) {
        targetMesh.material = m;
      }
    }
    mat = m;
    if (snap.colorHex !== null && m.color) m.color.setHex(snap.colorHex);
    if (m.userData) {
      m.userData.isDefaultClay = snap.isDefaultClay;
      m.userData.proceduralMap = snap.proceduralMap ? { ...snap.proceduralMap } : null;
    }
    if (snap.roughness !== undefined) m.roughness = snap.roughness;
    if (snap.metalness !== undefined) m.metalness = snap.metalness;
    if (snap.opacity !== undefined) m.opacity = snap.opacity;
    m.transparent = snap.transparent;
    if (snap.alphaTest !== undefined) m.alphaTest = snap.alphaTest;
    if (snap.alphaHash !== undefined) m.alphaHash = snap.alphaHash;
    if (snap.depthWrite !== undefined) m.depthWrite = snap.depthWrite;
    if (snap.normalScale && m.normalScale) m.normalScale.set(snap.normalScale[0], snap.normalScale[1]);
    if (snap.emissiveHex !== null && m.emissive) m.emissive.setHex(snap.emissiveHex);
    if (snap.emissiveIntensity !== undefined) m.emissiveIntensity = snap.emissiveIntensity;
    if (snap.envMapIntensity !== undefined) m.envMapIntensity = snap.envMapIntensity;
    m.wireframe = snap.wireframe;
    m.flatShading = snap.flatShading;
    if (snap.side !== undefined) m.side = snap.side;
    if (snap.slots) {
      for (const s of TEX_SLOTS) {
        const entry = snap.slots[s];
        if (entry?.tex) {
          const t = entry.tex;
          if (entry.repeat && t.repeat) t.repeat.set(entry.repeat[0], entry.repeat[1]);
          if (entry.offset && t.offset) t.offset.set(entry.offset[0], entry.offset[1]);
          if (entry.center && t.center) t.center.set(entry.center[0], entry.center[1]);
          if (entry.rotation !== undefined) t.rotation = entry.rotation;
          if (entry.flipY !== undefined) t.flipY = entry.flipY;
          if (entry.colorSpace !== undefined) t.colorSpace = entry.colorSpace;
          t.needsUpdate = true;
          m[s] = t;
        } else {
          m[s] = null;
        }
      }
    }
    if (m.isMeshPhysicalMaterial) {
      if (snap.transmission !== undefined) m.transmission = snap.transmission;
      if (snap.ior !== undefined) m.ior = snap.ior;
      if (snap.thickness !== undefined) m.thickness = snap.thickness;
      if (snap.thinWalled !== undefined) {
        if (!m.userData) m.userData = {};
        m.userData.thinWalled = Boolean(snap.thinWalled);
      }
      if (snap.clearcoat !== undefined) m.clearcoat = snap.clearcoat;
      if (snap.clearcoatRoughness !== undefined) m.clearcoatRoughness = snap.clearcoatRoughness;
      if (snap.sheen !== undefined) m.sheen = snap.sheen;
      if (snap.sheenRoughness !== undefined) m.sheenRoughness = snap.sheenRoughness;
      if (snap.sheenColorHex !== null && m.sheenColor) m.sheenColor.setHex(snap.sheenColorHex);
    }
    m.needsUpdate = true;
    smRef?.requestRender?.();
    smRef?.emit?.('sceneChanged', { source: 'inspector:material' });
  };

  const bindUndoableControl = (el, label, applyFn, { event = 'input', finalizeEvents = ['change', 'pointerup', 'blur'] } = {}) => {
    if (!el) return;
    let activeTx = null;
    const runApply = (e) => {
      if (!activeTx) {
        const before = captureMatState();
        applyFn(e);
        const after = captureMatState();
        if (smRef?.recordExecutedCommand) {
          const tx = { before, after };
          const cmd = {
            description: `Inspector: ${label}`,
            oldMaterial: before.matRef,
            newMaterial: after.matRef,
            oldTextures: collectSnapshotTextures(before),
            newTextures: collectSnapshotTextures(after),
            execute() { restoreMatState(tx.after); },
            undo() { restoreMatState(tx.before); },
            dispose(activeCtx = null) {
              for (const m of [tx.before?.matRef, tx.after?.matRef]) {
                if (!m || activeCtx?.disposedMats?.has(m)) continue;
                if (smRef && !smRef._isMaterialLive?.(m)) smRef.disposeMaterial?.(m, null, activeCtx);
              }
              safeDisposeTextures([...(cmd.oldTextures || []), ...(cmd.newTextures || [])], activeCtx);
            },
          };
          tx.cmd = cmd;
          activeTx = tx;
          smRef.recordExecutedCommand(cmd);
        }
      } else {
        applyFn(e);
        activeTx.after = captureMatState();
        if (activeTx.cmd) {
          activeTx.cmd.newMaterial = activeTx.after.matRef;
          activeTx.cmd.newTextures = collectSnapshotTextures(activeTx.after);
        }
      }
    };
    el.addEventListener(event, runApply);
    if (event === 'change') {
      el.addEventListener('change', () => { activeTx = null; });
    } else {
      for (const fe of finalizeEvents) {
        el.addEventListener(fe, () => {
          if (activeTx) {
            activeTx.after = captureMatState();
            if (activeTx.cmd) {
              activeTx.cmd.newMaterial = activeTx.after.matRef;
              activeTx.cmd.newTextures = collectSnapshotTextures(activeTx.after);
            }
            activeTx = null;
          }
        });
      }
    }
  };

  return {
    insp,
    smRef,
    targetMesh,
    matArray,
    matSlotIdx,
    getMat: () => mat,
    setMat: (next) => { mat = next; },
    safeDisposeTextures,
    captureMatState,
    restoreMatState,
    collectSnapshotTextures,
    bindUndoableControl,
  };
}

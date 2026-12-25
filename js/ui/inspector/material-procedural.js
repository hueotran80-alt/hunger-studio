/**
 * Inspector Material Procedural Textures & Architectural Worker PBR Controller.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import { dataBlockRegistry } from '../../core/data-blocks.js';
import { textureLeaseRegistry } from '../../render/texture-lease-registry.js';

const ARCH_WORKER_PATTERNS = new Set([
  'ashlar_stone', 'weathered_concrete', 'stucco_plaster', 'roof_slates',
  'clay_roof_tiles', 'wood_grain', 'checkered_marble', 'stained_mosaic', 'mullioned_glass'
]);

export function bindMaterialProcedural(ctx, card) {
  const { insp, smRef, targetMesh, matSlotIdx, getMat, setMat, bindUndoableControl } = ctx;
  const initMat = getMat();

  let currentProcType = 'none';
  let currentRepeat = 4;
  let currentBump = (initMat.normalScale && initMat.normalScale.x) ? initMat.normalScale.x : 1.0;
  let slotNormal = true;
  let slotDiffuse = false;
  let slotRough = false;

  if (initMat.userData?.proceduralMap?.type) {
    currentProcType = initMat.userData.proceduralMap.type;
    if (initMat.userData.proceduralMap.repeat) currentRepeat = initMat.userData.proceduralMap.repeat;
    if (initMat.userData.proceduralMap.bumpIntensity) currentBump = initMat.userData.proceduralMap.bumpIntensity;
    if (initMat.userData.proceduralMap.applyNormal !== undefined) slotNormal = initMat.userData.proceduralMap.applyNormal;
    if (initMat.userData.proceduralMap.applyDiffuse !== undefined) slotDiffuse = initMat.userData.proceduralMap.applyDiffuse;
    if (initMat.userData.proceduralMap.applyRoughness !== undefined) slotRough = initMat.userData.proceduralMap.applyRoughness;
  }

  const selectProc = card.body.querySelector('#mat-proc-preset');
  const optionsWrap = card.body.querySelector('#mat-proc-options-wrap');
  const chkNormal = card.body.querySelector('#mat-slot-normal');
  const chkDiffuse = card.body.querySelector('#mat-slot-diffuse');
  const chkRough = card.body.querySelector('#mat-slot-roughness');
  const sliderBump = card.body.querySelector('#mat-bump-intensity');
  const valBump = card.body.querySelector('#mat-bump-val');
  const sliderRepeat = card.body.querySelector('#mat-uv-repeat');
  const valRepeat = card.body.querySelector('#mat-uv-repeat-val');
  const btnReroll = card.body.querySelector('#btn-mat-reroll');
  const swatchCanvas = card.body.querySelector('#mat-proc-swatch');
  const descText = card.body.querySelector('#mat-proc-desc');

  if (selectProc) selectProc.value = currentProcType;
  if (optionsWrap) optionsWrap.style.display = currentProcType !== 'none' ? 'block' : 'none';
  if (chkNormal) chkNormal.checked = slotNormal;
  if (chkDiffuse) chkDiffuse.checked = slotDiffuse;
  if (chkRough) chkRough.checked = slotRough;
  if (sliderBump) sliderBump.value = currentBump;
  if (valBump) valBump.textContent = Number(currentBump).toFixed(2);
  if (sliderRepeat) sliderRepeat.value = currentRepeat;
  if (valRepeat) valRepeat.textContent = `${currentRepeat}x`;

  let seedCounter = Math.floor(Math.random() * 10000);
  if (!insp._preProceduralBackups) insp._preProceduralBackups = new WeakMap();
  const getBackupKey = (meshObj, slot) => `${meshObj?.uuid || 'mesh'}:${slot}`;
  const getSlotBackupMap = (meshObj) => {
    let m = insp._preProceduralBackups.get(meshObj);
    if (!m) { m = new Map(); insp._preProceduralBackups.set(meshObj, m); }
    return m;
  };

  const updateProceduralState = () => {
    let mat = getMat();
    const type = selectProc ? selectProc.value : 'none';
    const mStudio = window.materialStudio || (window.app ? window.app.materialStudio : null);
    const pbrTarget = targetMesh || insp.targetObject;
    const backupKey = getBackupKey(pbrTarget, matSlotIdx);

    insp._procPbrAbort?.abort?.();
    insp._procPbrAbort = null;
    insp._procPbrGen = (insp._procPbrGen || 0) + 1;

    if (type === 'none') {
      if (optionsWrap) optionsWrap.style.display = 'none';
      const slotMap = pbrTarget ? insp._preProceduralBackups.get(pbrTarget) : null;
      const prev = slotMap?.get(backupKey) || null;
      if (prev && pbrTarget) {
        const oldSlotMat = Array.isArray(pbrTarget.material) ? pbrTarget.material[matSlotIdx] : pbrTarget.material;
        if (prev.originalMaterial) {
          if (Array.isArray(pbrTarget.material)) {
            const nextArr = pbrTarget.material.slice();
            nextArr[matSlotIdx] = prev.originalMaterial;
            pbrTarget.material = nextArr;
          } else {
            pbrTarget.material = prev.originalMaterial;
          }
          mat = prev.originalMaterial;
          setMat(mat);
          if (oldSlotMat && oldSlotMat !== prev.originalMaterial) {
            const root = insp.sceneManager?.rootContainer || insp.sceneManager?.scene;
            if (!root || !dataBlockRegistry.isMaterialShared(oldSlotMat, root, null)) {
              textureLeaseRegistry.release(oldSlotMat);
            }
          }
        }
        mat.map = prev.map || null;
        mat.normalMap = prev.normalMap || null;
        mat.roughnessMap = prev.roughnessMap || null;
        slotMap.delete(backupKey);
      } else {
        mat.normalMap = null;
        mat.map = null;
        mat.roughnessMap = null;
      }
      mat.needsUpdate = true;
      if (mat.userData) mat.userData.proceduralMap = null;
      insp.sceneManager?.requestRender?.();
      return;
    }

    if (optionsWrap) optionsWrap.style.display = 'block';
    if (!mStudio) return;

    mat.userData = mat.userData || {};
    const slotMap = pbrTarget ? getSlotBackupMap(pbrTarget) : null;
    if (slotMap && !slotMap.has(backupKey)) {
      slotMap.set(backupKey, {
        originalMaterial: mat,
        map: mat.map || null,
        normalMap: mat.normalMap || null,
        roughnessMap: mat.roughnessMap || null,
      });
    }
    const prevMaps = slotMap?.get(backupKey) || null;

    const repeat = parseFloat(sliderRepeat ? sliderRepeat.value : 4);
    const bump = parseFloat(sliderBump ? sliderBump.value : 1.0);
    const applyNorm = chkNormal ? chkNormal.checked : true;
    const applyDiff = chkDiffuse ? chkDiffuse.checked : false;
    const applyRgh = chkRough ? chkRough.checked : false;

    if (ARCH_WORKER_PATTERNS.has(type) && window.studio?.applyProceduralPBR) {
      if (!pbrTarget) return;
      const activeSlot = matSlotIdx;
      const currentMat = Array.isArray(pbrTarget.material)
        ? (pbrTarget.material[activeSlot] || pbrTarget.material[0])
        : pbrTarget.material;
      const wasArch = ARCH_WORKER_PATTERNS.has(currentMat?.userData?.proceduralMap?.type);
      if (!wasArch) {
        if (chkDiffuse) chkDiffuse.checked = true;
        if (chkRough) chkRough.checked = true;
      }
      const useDiff = chkDiffuse ? chkDiffuse.checked : true;
      const useRough = chkRough ? chkRough.checked : true;
      insp._procPbrAbort?.abort?.();
      const ac = new AbortController();
      insp._procPbrAbort = ac;
      const reqGen = (insp._procPbrGen = (insp._procPbrGen || 0) + 1);
      if (descText) descText.textContent = `Generating ${type} (Worker PBR)…`;
      window.studio.applyProceduralPBR(pbrTarget, {
        pattern: type,
        resolution: 1024,
        repeat,
        slotIndex: Array.isArray(pbrTarget.material) ? activeSlot : undefined,
        normalScale: applyNorm ? bump : 0,
        useDiffuseMap: useDiff,
        useRoughnessMap: useRough,
        seed: seedCounter,
        signal: ac.signal,
      }).then(() => {
        if (reqGen !== insp._procPbrGen || ac.signal.aborted || (insp.targetObject && insp.targetObject !== pbrTarget)) return;
        const updatedMat = Array.isArray(pbrTarget.material)
          ? (pbrTarget.material[activeSlot] || pbrTarget.material[0])
          : pbrTarget.material;
        if (updatedMat) {
          updatedMat.userData = updatedMat.userData || {};
          updatedMat.userData.proceduralMap = {
            type,
            repeat,
            bumpIntensity: bump,
            applyNormal: applyNorm,
            applyDiffuse: useDiff,
            applyRoughness: useRough,
          };
          setMat(updatedMat);
        }
        if (descText) descText.textContent = `Applied ${type} (sRGB Albedo · Linear Normal/Roughness)`;
        insp.sceneManager?.requestRender?.();
      }).catch((err) => {
        if (reqGen !== insp._procPbrGen || err?.name === 'AbortError') return;
        if (descText) descText.textContent = `Procedural error: ${err?.message || err}`;
      });
      return;
    }

    const proc = mStudio.generateProceduralTexture(type, { repeat, bumpIntensity: bump, seed: seedCounter });
    if (!proc) return;

    const THREE_REF = mStudio.THREE || window.THREE;
    const wrapMode = THREE_REF ? THREE_REF.RepeatWrapping : 1000;
    const beforeSnapshot = {
      map: mat.map || null,
      normalMap: mat.normalMap || null,
      roughnessMap: mat.roughnessMap || null,
      normalScaleX: mat.normalScale?.x ?? 1,
      normalScaleY: mat.normalScale?.y ?? 1,
      proceduralMap: mat.userData?.proceduralMap ? { ...mat.userData.proceduralMap } : null,
    };
    const cloneTex = (tex) => {
      if (!tex) return null;
      const c = typeof tex.clone === 'function' ? tex.clone() : tex;
      if (c !== tex && tex.image) c.image = tex.image;
      return c;
    };

    if (applyNorm && proc.normalMap) {
      const nTex = cloneTex(proc.normalMap);
      nTex.wrapS = wrapMode;
      nTex.wrapT = wrapMode;
      nTex.repeat.set(repeat, repeat);
      if (THREE_REF?.NoColorSpace !== undefined) nTex.colorSpace = THREE_REF.NoColorSpace;
      nTex.needsUpdate = true;
      mat.normalMap = nTex;
      if (!mat.normalScale) {
        mat.normalScale = (THREE_REF && THREE_REF.Vector2) ? new THREE_REF.Vector2(bump, bump) : { x: bump, y: bump, set(x, y) { this.x = x; this.y = y; } };
      } else {
        mat.normalScale.set(bump, bump);
      }
    } else {
      mat.normalMap = prevMaps?.normalMap || null;
    }

    if (applyDiff && proc.texture) {
      const dTex = cloneTex(proc.texture);
      dTex.wrapS = wrapMode;
      dTex.wrapT = wrapMode;
      dTex.repeat.set(repeat, repeat);
      if (THREE_REF?.SRGBColorSpace !== undefined) dTex.colorSpace = THREE_REF.SRGBColorSpace;
      dTex.needsUpdate = true;
      mat.map = dTex;
    } else {
      mat.map = prevMaps?.map || null;
    }

    if (applyRgh) {
      let rTex = proc.roughnessMap || null;
      if (!rTex && proc.heightCanvas && THREE_REF) {
        const rw = proc.heightCanvas.width;
        const rh = proc.heightCanvas.height;
        const roughCanvas = document.createElement('canvas');
        roughCanvas.width = rw;
        roughCanvas.height = rh;
        const hCtx = proc.heightCanvas.getContext('2d');
        const rCtx = roughCanvas.getContext('2d');
        if (hCtx && rCtx) {
          const imgData = hCtx.getImageData(0, 0, rw, rh);
          const px = imgData.data;
          for (let i = 0; i < px.length; i += 4) {
            const hNorm = px[i] / 255;
            const roughByte = Math.round((0.85 - hNorm * 0.60) * 255);
            px[i] = roughByte;
            px[i + 1] = roughByte;
            px[i + 2] = roughByte;
            px[i + 3] = 255;
          }
          rCtx.putImageData(imgData, 0, 0);
          rTex = new THREE_REF.CanvasTexture(roughCanvas);
        } else {
          rTex = new THREE_REF.CanvasTexture(proc.heightCanvas);
        }
      }
      if (rTex) {
        rTex.wrapS = wrapMode;
        rTex.wrapT = wrapMode;
        rTex.repeat.set(repeat, repeat);
        if (THREE_REF?.NoColorSpace !== undefined) rTex.colorSpace = THREE_REF.NoColorSpace;
        rTex.needsUpdate = true;
        mat.roughnessMap = rTex;
      }
    } else {
      mat.roughnessMap = prevMaps?.roughnessMap || null;
    }

    mat.userData.proceduralMap = {
      type,
      repeat,
      bumpIntensity: bump,
      applyNormal: applyNorm,
      applyDiffuse: applyDiff,
      applyRoughness: applyRgh
    };

    mat.needsUpdate = true;
    const afterSnapshot = {
      map: mat.map || null,
      normalMap: mat.normalMap || null,
      roughnessMap: mat.roughnessMap || null,
      normalScaleX: mat.normalScale?.x ?? 1,
      normalScaleY: mat.normalScale?.y ?? 1,
      proceduralMap: { ...mat.userData.proceduralMap },
    };
    if (insp.sceneManager?.recordExecutedCommand) {
      const targetMat = mat;
      const sm = insp.sceneManager;
      const applySnap = (snap) => {
        targetMat.map = snap.map;
        targetMat.normalMap = snap.normalMap;
        targetMat.roughnessMap = snap.roughnessMap;
        if (targetMat.normalScale?.set) targetMat.normalScale.set(snap.normalScaleX, snap.normalScaleY);
        targetMat.userData = targetMat.userData || {};
        targetMat.userData.proceduralMap = snap.proceduralMap ? { ...snap.proceduralMap } : null;
        targetMat.needsUpdate = true;
        sm.requestRender?.();
      };
      insp.sceneManager.recordExecutedCommand({
        name: `Procedural Texture (${type})`,
        execute() { applySnap(afterSnapshot); },
        undo() { applySnap(beforeSnapshot); },
      });
    }

    if (swatchCanvas) {
      const sCtx = swatchCanvas.getContext('2d');
      const src = (applyNorm && proc.normalCanvas) ? proc.normalCanvas : (proc.canvas || proc.heightCanvas);
      if (src) {
        sCtx.clearRect(0, 0, 44, 44);
        sCtx.drawImage(src, 0, 0, 44, 44);
      }
    }

    if (descText) {
      const descs = {
        brushed: 'Anisotropic scratch lines along axis (Sobel Normal)',
        noise: 'Multi-octave Perlin fBm fractal heightmap',
        voronoi: 'Worley distance cellular pattern for scales/leather',
        carbon: '2x2 twill weave composite with 3D thread relief',
        marble: 'Sinusoidal vein turbulence marble stone',
        wood: 'Harmonic ring curvature wood grain'
      };
      descText.textContent = descs[type] || 'Procedural texture & normal map';
    }

    insp.sceneManager?.requestRender?.();
  };

  selectProc?.addEventListener('change', () => {
    seedCounter = Math.floor(Math.random() * 10000);
    updateProceduralState();
  });
  chkNormal?.addEventListener('change', updateProceduralState);
  chkDiffuse?.addEventListener('change', updateProceduralState);
  chkRough?.addEventListener('change', updateProceduralState);

  bindUndoableControl(sliderBump, 'Procedural Normal Scale', (e) => {
    const mat = getMat();
    const v = parseFloat(e.target.value);
    if (valBump) valBump.textContent = v.toFixed(2);
    if (mat.normalScale) mat.normalScale.set(v, v);
    if (mat.userData?.proceduralMap) mat.userData.proceduralMap.bumpIntensity = v;
    smRef?.requestRender?.();
  });

  sliderRepeat?.addEventListener('input', (e) => {
    const v = parseInt(e.target.value, 10);
    if (valRepeat) valRepeat.textContent = `${v}x`;
    updateProceduralState();
  });

  btnReroll?.addEventListener('click', () => {
    seedCounter = Math.floor(Math.random() * 10000);
    updateProceduralState();
  });
}

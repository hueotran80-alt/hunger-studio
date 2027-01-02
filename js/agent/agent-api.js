import { consumeAddonApproval } from '../core/registry-policy.js';
import * as THREE from 'three';
import { assertExportActive, exportBase64, exportFailure, validateExportOptions } from '../exporters/export-lifecycle.js';
import { AgentError, dependencyError, guardUVWrite, assertArg, toErrorObject, ok, IdRegistry, LogBuffer, EventBus, RateLimiter, TxManager, vec, colorHex, fnv1a, stableStringify, toPlain } from './agent-core.js';
import { acquireSceneWriteLease, getActiveSceneWriteLease, tryAcquireSceneWriteLeaseSync } from '../core/mutation-guard.js';
import { verifyAndConsumeVoiceApproval } from '../ai/voice/voice-approval-authority.js';
import { AgentUI } from './agent-ui.js';
import { AgentManifest, API_TOOL_DEFS, SHORTCUTS } from './agent-manifest.js';
import { createAssetTools } from './agent-assets.js';
import { createCadTools } from './agent-cad.js';
import { createEditAndModifierTools } from './agent-edit.js';
import { createShaderTools } from './agent-shader.js';
import { createPaintAndBakeTools } from './agent-paint-bake.js';
import { createAnimationTools } from './agent-animation.js';
import { createTimelineTools } from './agent-timeline.js';
import { createPhysicsTools } from './agent-physics.js';
import { createRigTools } from './agent-rig.js';
import { createDiagnosticsTools } from './agent-diagnostics.js';
import { createSceneIntelTools } from './agent-scene-intel.js';
import { createVideoLookDevTools } from './agent-video-lookdev.js';
import { createCloudExportTools } from './agent-cloud-export.js';
import { createTutorialTools } from './agent-tutorial.js';
import { createSculptTools } from './agent-sculpt-tools.js';
import { createInspectTools, isCaptureOverlay } from './agent-inspect.js';
import { createObjectTools } from './agent-object-tools.js';
import { calibratePBR, validatePBRMaterial } from '../core/pbr-calibrator.js';
import { textureLeaseRegistry } from '../render/texture-lease-registry.js';
import { rehydrateShaderGraphIfPresent } from '../core/shader-compiler-three.js';
import { getShaderGraphForMaterial } from '../core/shader-graph.js';

const PBR = { baseColor: 'color', metalness: 'metalness', roughness: 'roughness', emissive: 'emissive', emissiveIntensity: 'emissiveIntensity', specularIntensity: 'specularIntensity', clearcoat: 'clearcoat', clearcoatRoughness: 'clearcoatRoughness', transmission: 'transmission', thickness: 'thickness', ior: 'ior', sheen: 'sheen', sheenRoughness: 'sheenRoughness', sheenColor: 'sheenColor', opacity: 'opacity' };
const SLOTS = { baseColor: 'map', normal: 'normalMap', roughness: 'roughnessMap', metalness: 'metalnessMap', ao: 'aoMap', emissive: 'emissiveMap', height: 'bumpMap' };
const MAT_SCALARS = ['roughness', 'metalness', 'opacity', 'transparent', 'wireframe', 'side', 'emissiveIntensity', 'specularIntensity', 'clearcoat', 'clearcoatRoughness', 'transmission', 'thickness', 'ior', 'sheen', 'sheenRoughness', 'vertexColors', 'flatShading'];
const MAT_COLORS = ['color', 'emissive', 'sheenColor'];

async function agentExport(exporter, options) {
  try {
    if (!exporter?.exportGLTF) throw new AgentError('E_UNSUPPORTED', 'Exporter is unavailable.');
    assertExportActive(options);
    const result = await exporter.exportGLTF(null, { ...options, download: false, quiet: true });
    assertExportActive(options);
    if (!result || !(result.blob?.size || result.buffer?.byteLength || result.json?.length)) {
      throw new Error('Empty export.');
    }
    return result;
  } catch (err) {
    const { code, message } = exportFailure(err);
    throw new AgentError(code, message);
  }
}

export async function createAgent(app) {
  const sm = app.sceneManager;
  const ctx = { app, engine: app.engine, sceneManager: sm, log: new LogBuffer(), events: new EventBus(), ids: new IdRegistry('obj_'), textures: new IdRegistry('tex_', 'agentTextureId'), materials: new IdRegistry('mat_', 'agentMatId') };
  const rate = new RateLimiter({ scene: 300, assets: 60 });
  const tx = new TxManager(ctx); tx.install();
  ctx.ui = new AgentUI(ctx); ctx.manifest = new AgentManifest(ctx); ctx.notify = text => ctx.ui.notify(text);
  let busy = false;
  ctx.scan = () => [...tx.snap.collectNodes()].filter(o => o !== sm.rootContainer);
  const uniqueName = (object, requested) => {
    const names = new Set(ctx.scan().filter(o => o !== object).map(o => o.name));
    const base = String(requested || object.type || 'Object');
    let name = base, n = 1;
    while (names.has(name)) name = `${base}_${String(n++).padStart(3, '0')}`;
    return name;
  };
  // Xương KHÔNG bị đổi tên: track animation (mocap, clip của file .glb) bind theo
  // tên xương, đổi tên một cái là cả hoạt cảnh im lặng không chạy.
  const registerNode = o => {
    if (o.userData?.isSystemObject || o.userData?.isHelper) return;
    ctx.ids.assign(o);
    // Naming the loader's internal aim would turn it into authored content
    // on every export. Keep real names, including user edits, intact.
    if (o.userData?._gltfLightAim && o.parent?.target === o) return;
    if (!o.isBone && !o.userData?.isSkeletonRoot) o.name = uniqueName(o, o.name);
  };
  ctx.assignHierarchy = root => root.traverse(registerNode);
  ctx.scan().forEach(registerNode);
  sm.on('objectAdded', ({ object }) => ctx.assignHierarchy(object));
  ctx.node = id => {
    const o = ctx.scan().find(o => ctx.ids.assign(o) === id);
    if (!o) throw new AgentError('E_NOT_FOUND', `Object '${id}' is not in the scene.`, 'Use agent.scene.tree() or agent.scene.find() first.');
    return o;
  };
  ctx.mesh = id => { const o = ctx.node(id); assertArg(o.isMesh, `${id} is not a mesh.`, 'Select a mesh child from agent.scene.tree().'); return o; };
  ctx.materialsOf = o => { const m = o.userData?.__originalMaterial || o.material; return m ? (Array.isArray(m) ? m : [m]) : []; };
  ctx.setMaterials = (o, materials) => {
    const m = materials.length === 1 ? materials[0] : materials;
    if (o.userData?.__originalMaterial) o.userData.__originalMaterial = m; else o.material = m;
    if (app.currentShadingMode === 'material' || app.currentShadingMode === 'rendered') o.material = m;
  };
  ctx.changed = () => { app.engine?.markShadowDirty?.(); app.engine?.requestRender?.(); window.dispatchEvent(new Event('blender:geometryChanged')); sm.emit('hierarchyChanged'); };
  if (typeof sm._sceneEpoch !== 'number') sm._sceneEpoch = 1;
  const abortErrorFromExecCtx = (execCtx, fallbackMsg = 'Operation cancelled or timed out.') => {
    const sig = execCtx?.signal;
    const isTimeout = sig?.reason?.code === 'E_TIMEOUT';
    return new AgentError(
      isTimeout ? 'E_TIMEOUT' : 'E_CANCELLED',
      sig?.reason?.message || fallbackMsg,
      '',
      execCtx?.toolId || '',
    );
  };
  const createScopedCtx = (execCtx = null, onCommit = null) => {
    const trustedExec = execCtx && typeof execCtx === 'object' ? {
      signal: execCtx.signal || null,
      sessionToken: execCtx.sessionToken || null,
      expectedUndoTxId: execCtx.expectedUndoTxId,
      groupId: execCtx.groupId || null,
      ownerToken: execCtx.ownerToken || null,
      guard: typeof execCtx.guard === 'function' ? execCtx.guard : null,
      markDispatched: typeof execCtx.markDispatched === 'function' ? execCtx.markDispatched : null,
      readOnly: Boolean(execCtx.readOnly),
      txMode: execCtx.txMode || null,
      timeoutMs: execCtx.timeoutMs || null,
      deadlineAtMs: execCtx.deadlineAtMs,
      requestId: execCtx.requestId || null,
      caller: execCtx.caller,
      confirmed: Boolean(execCtx.confirmed),
      voiceApprovalProof: execCtx.voiceApprovalProof || null,
      toolId: execCtx.toolId || '',
      sceneEpoch: execCtx.sceneEpoch ?? sm._sceneEpoch,
    } : null;
    const reqCtx = Object.create(ctx);
    reqCtx.execCtx = trustedExec;
    reqCtx.assertActive = () => {
      if (!trustedExec) return;
      if (trustedExec.signal?.aborted || trustedExec.guard?.isRevoked?.()) {
        throw abortErrorFromExecCtx(trustedExec);
      }
      if (trustedExec.groupId && tx.stack[0]?.txId !== trustedExec.groupId) {
        throw new AgentError('E_CANCELLED', 'Explicit transaction ended while request was pending.', '', trustedExec.toolId);
      }
      if (trustedExec.sceneEpoch !== undefined && sm._sceneEpoch !== undefined && sm._sceneEpoch !== trustedExec.sceneEpoch) {
        throw new AgentError('E_CANCELLED', 'Scene was replaced while request was pending.', '', trustedExec.toolId);
      }
    };
    reqCtx.confirm = async (confirmOpts = {}) => {
      reqCtx.assertActive();
      const merged = {
        ...confirmOpts,
        ...(trustedExec?.signal ? { signal: trustedExec.signal } : {}),
        ...(trustedExec?.timeoutMs && !confirmOpts.timeoutMs ? { timeoutMs: trustedExec.timeoutMs } : {}),
      };
      const approved = await ctx.confirm(merged);
      reqCtx.assertActive();
      return approved;
    };
    reqCtx.requireConfirm = async (title, message, reqOpts = {}) => {
      reqCtx.assertActive();
      if (trustedExec?.caller === 'addon') {
        if (!consumeAddonApproval(execCtx.addonApproval, trustedExec.toolId)) {
          throw new AgentError('E_CONFIRM_REQUIRED', 'Add-on action requires approval.');
        }
        return;
      }
      if (trustedExec?.voiceApprovalProof) {
        const check = verifyAndConsumeVoiceApproval(trustedExec.voiceApprovalProof, {
          scope: 'destructive', sceneManager: sm, caller: trustedExec.caller, confirmed: trustedExec.confirmed,
          toolId: trustedExec.toolId,
          targetIdentity: reqOpts?.targetIdentity,
        });
        if (!check.ok) {
          throw new AgentError(check.code || 'E_PERMISSION', 'Voice destructive approval rejected or expired.');
        }
        reqCtx.assertActive();
        return;
      }
      if (!reqOpts?.confirm) throw new AgentError('E_NEEDS_CONFIRM', title, 'Pass {confirm:true} to show a user confirmation dialog.');
      if (!await reqCtx.confirm({ title, message, danger: true })) {
        reqCtx.assertActive();
        throw new AgentError('E_PERMISSION', 'User declined the action.');
      }
      reqCtx.assertActive();
    };
    reqCtx.mutate = async (label, mutFn, mutOpts = {}) => {
      reqCtx.assertActive();
      const requestedMode = mutOpts.txMode ?? (trustedExec?.txMode && trustedExec.txMode !== 'dynamic' ? trustedExec.txMode : null);
      if (trustedExec?.readOnly || requestedMode === 'none') {
        throw new AgentError('E_PERMISSION', `readOnly context forbids mutating scene ("${label}").`, '', trustedExec?.toolId || label);
      }
      return ctx.mutate(label, async (activeTx) => {
        reqCtx.assertActive();
        const out = await mutFn(activeTx);
        reqCtx.assertActive();
        return out;
      }, {
        deep: Boolean(mutOpts.deep),
        txMode: requestedMode,
        targetObjects: mutOpts.targetObjects ?? null,
        captureTimeline: Boolean(mutOpts.captureTimeline),
        captureCollections: Boolean(mutOpts.captureCollections),
        captureAutoLOD: Boolean(mutOpts.captureAutoLOD),
        captureLookDev: Boolean(mutOpts.captureLookDev),
        readOnly: Boolean(trustedExec?.readOnly),
        signal: trustedExec ? trustedExec.signal : (mutOpts.signal ?? null),
        ownerToken: trustedExec ? trustedExec.ownerToken : (mutOpts.ownerToken ?? null),
        sessionToken: trustedExec ? trustedExec.sessionToken : (mutOpts.sessionToken ?? null),
        guard: trustedExec ? trustedExec.guard : (mutOpts.guard ?? null),
        sceneEpoch: trustedExec ? trustedExec.sceneEpoch : (mutOpts.sceneEpoch ?? sm._sceneEpoch),
        onCommit,
      });
    };
    return Object.freeze(reqCtx);
  };

  ctx.mutate = async (label, fn, { deep = false, txMode = null, readOnly = false, ownerToken = null, sessionToken = null, signal = null, guard = null, sceneEpoch = null, targetObjects = null, captureTimeline = false, captureCollections = false, captureAutoLOD = false, captureLookDev = false, onCommit = null } = {}) => {
    if (readOnly === true || txMode === 'none') {
      throw new AgentError('E_PERMISSION', `readOnly context forbids mutating scene ("${label}").`);
    }
    if (signal?.aborted || guard?.isRevoked?.()) {
      throw abortErrorFromExecCtx({ signal, toolId: label });
    }
    const rootTx = tx.stack[0] || null;
    const sameOwner = Boolean(ownerToken && tx.activeOwnerToken && ownerToken === tx.activeOwnerToken);
    const canJoinExplicit = Boolean(
      !ownerToken
      && !busy
      && tx.open
      && tx.activeOwnerToken
      && (rootTx?.explicit === true && (!rootTx.sessionToken || rootTx.sessionToken === sessionToken))
    );
    const effectiveOwner = ownerToken || (canJoinExplicit ? tx.activeOwnerToken : Symbol(label));
    let leaseHandle = null;
    if (!sameOwner) {
      const leaseOpts = {
        kind: 'agent',
        label,
        ownerToken: effectiveOwner,
        signal,
        waitUnwindingMs: 5000,
        isUnwinding: () => Boolean(signal?.aborted || guard?.isRevoked?.()),
      };
      try {
        const existingLease = getActiveSceneWriteLease(sm);
        if (existingLease && existingLease.ownerToken !== effectiveOwner) {
          if (!existingLease.isUnwinding()) {
            throw new AgentError('E_TX_CONFLICT', `Another ${existingLease.kind} scene transaction currently holds the SceneManager.`, 'Await the previous call before starting another write.', label);
          }
          leaseHandle = await acquireSceneWriteLease(sm, leaseOpts);
        } else {
          leaseHandle = tryAcquireSceneWriteLeaseSync(sm, leaseOpts);
        }
      } catch (leaseErr) {
        if (leaseErr instanceof AgentError) throw leaseErr;
        if (leaseErr?.code === 'E_CANCELLED' || leaseErr?.code === 'E_TIMEOUT') {
          throw new AgentError(leaseErr.code, leaseErr.message, '', label);
        }
        throw new AgentError('E_TX_CONFLICT', leaseErr?.message || 'Another scene transaction is running.', 'Await the previous call before starting another write.', label);
      }
    }
    if (busy && !sameOwner) {
      leaseHandle?.release?.();
      throw new AgentError('E_TX_CONFLICT', 'Another agent write is running.', 'Await the previous call before starting another write.');
    }
    const tookBusy = !busy;
    busy = true;
    try {
      // Position writes already have an owner and a per-axis undo record. A nested
      // scene snapshot would capture unrelated edits between transform and commit.
      if (rootTx?.positionEdits) {
        if (!sameOwner || rootTx.sessionToken !== sessionToken || label !== 'object.transform' || tx.current !== rootTx) {
          throw new AgentError('E_TX_CONFLICT', 'Only the correction owner may transform positions.');
        }
        return await fn(rootTx);
      }
      const root = !tx.current;
      const outcome = await tx.run(label, fn, { deep, txMode, readOnly, ownerToken: effectiveOwner, signal, guard, sceneEpoch, targetObjects, captureTimeline, captureCollections, captureAutoLOD, captureLookDev });
      if (root && outcome.tx.committed) onCommit?.(outcome.tx.txId);
      return outcome.result;
    } finally {
      if (tookBusy) busy = false;
      leaseHandle?.release?.();
    }
  };
  ctx.detach = object => {
    object.traverse(o => { if (o.userData.id && sm.objects.has(o.userData.id)) sm.objects.delete(o.userData.id); });
    if (app.engine.transformControls.object && (app.engine.transformControls.object === object || object.getObjectByProperty('uuid', app.engine.transformControls.object.uuid))) app.engine.transformControls.detach();
    object.removeFromParent();
    sm.setSelection(sm.getSelectedObjects().filter(o => o.parent));
    sm.emit('objectRemoved', { object });
  };
  ctx.confirm = opts => ctx.ui.confirm(opts);
  ctx.requireConfirm = async (title, message, opts = {}) => {
    if (!opts.confirm) throw new AgentError('E_NEEDS_CONFIRM', title, 'Pass {confirm:true} to show a user confirmation dialog.');
    if (!await ctx.confirm({ title, message, danger: true })) throw new AgentError('E_PERMISSION', 'User declined the action.');
  };
  const describeNodeBase = (o, includeDetails) => {
    const node = { agentId: ctx.ids.assign(o), name: o.name, type: o.type, uuid: o.uuid, visible: o.visible, locked: !!o.userData.locked,
      transform: { pos: vec(o.position), rot: [o.rotation.x, o.rotation.y, o.rotation.z].map(v => Math.round(v * 10000) / 10000), scale: vec(o.scale) },
      material: ctx.materialsOf(o).map(m => ({ matId: ctx.materials.assign(m), name: m.name, type: m.type })) };
    if (includeDetails) {
      const geomInfo = {
        vertices: 0,
        faces: 0,
        type: o.isInstancedMesh ? 'InstancedMesh' : o.type,
        instances: o.isInstancedMesh ? o.count : 1,
      };
      if (o.geometry) {
        geomInfo.vertices = o.geometry.attributes?.position?.count || 0;
        geomInfo.faces = o.geometry.index
          ? Math.floor(o.geometry.index.count / 3)
          : Math.floor(geomInfo.vertices / 3);
      }
      const rawMats = ctx.materialsOf(o);
      let legacyMaterial = null;
      if (rawMats.length > 0) {
        const m = rawMats[0];
        legacyMaterial = {
          color: m.color ? '#' + m.color.getHexString() : null,
          roughness: m.roughness,
          metalness: m.metalness,
          wireframe: !!m.wireframe,
        };
      }
      node.legacyId = o.userData?.id || o.uuid;
      node.selected = sm.isSelected ? sm.isSelected(o) : (sm.getActiveObject() === o);
      node.geometry = geomInfo;
      node.legacyMaterial = legacyMaterial;
    }
    return node;
  };
  const describe = (o, opts = {}, level = 0, allowedSet = null) => {
    const { depth = 20, compact = false, includeDetails = false } = opts || {};
    const rootNode = describeNodeBase(o, includeDetails);
    if (compact || level >= depth) return rootNode;
    const allowed = allowedSet || new Set(ctx.scan());
    const stack = [{ obj: o, node: rootNode, lvl: level }];
    while (stack.length > 0) {
      const { obj, node, lvl } = stack.pop();
      if (lvl >= depth) continue;
      const children = [];
      for (let i = 0; i < obj.children.length; i += 1) {
        const c = obj.children[i];
        if (!allowed.has(c)) continue;
        const cNode = describeNodeBase(c, includeDetails);
        children.push(cNode);
        if (lvl + 1 < depth) stack.push({ obj: c, node: cNode, lvl: lvl + 1 });
      }
      node.children = children;
    }
    return rootNode;
  };
  const info = id => {
    const o = ctx.node(id), geometry = o.geometry;
    o.updateWorldMatrix(true, true);
    const bounds = new THREE.Box3().setFromObject(o);
    const bones = []; o.traverse(c => { if (c.isBone) bones.push({ agentId: ctx.ids.assign(c), name: c.name }); });
    return { ...describe(o, { compact: true }), geometry: geometry ? { verts: geometry.attributes.position?.count || 0, tris: (geometry.index?.count || geometry.attributes.position?.count || 0) / 3, uvSets: Object.keys(geometry.attributes).filter(k => /^uv\d*$/.test(k)), attributes: Object.fromEntries(Object.entries(geometry.attributes).map(([k, a]) => [k, { count: a.count, itemSize: a.itemSize }])) } : null,
      materials: ctx.materialsOf(o).map(m => ({
        matId: ctx.materials.assign(m),
        name: m.name,
        type: m.type,
        thickness: Number(m.thickness ?? 0),
        thinWalled: Boolean(m.userData?.thinWalled),
        maps: Object.fromEntries(Object.entries(SLOTS).map(([key, slot]) => [key, m[slot] ? { textureId: ctx.textures.assign(m[slot]), name: m[slot].name } : null])),
        pbr: {
          ...Object.fromEntries(Object.entries(PBR).filter(([, p]) => p in m).map(([key, p]) => [key, m[p]?.isColor ? colorHex(m[p]) : m[p]])),
          thickness: Number(m.thickness ?? 0),
          thinWalled: Boolean(m.userData?.thinWalled)
        }
      })),
      bounds: bounds.isEmpty() ? null : { min: vec(bounds.min), max: vec(bounds.max), size: vec(bounds.getSize(new THREE.Vector3())) }, bones, morphTargets: o.morphTargetDictionary || null };
  };
  const toolInvokers = new Map();
  const wrap = (toolId, fn, { bucket, write = false, deep = false, passReqCtx = false, passReqCtxAt = null, register = true } = {}) => {
    const runWithExec = async (args, execCtx = null) => {
      // Only this invocation's nonempty, top-level transaction can certify a write.
      let committedTxId;
      const reqCtx = createScopedCtx(execCtx, id => { committedTxId = id; });
      const start = performance.now();
      try {
        reqCtx.assertActive();
        if (bucket) {
          const r = rate.take(bucket);
          if (!r.allowed) throw new AgentError('E_PERMISSION', `Rate limit ${r.limit}/minute exceeded.`, `Retry in ${Math.ceil(r.retryInMs / 1000)} seconds.`);
        }
        if (execCtx?.readOnly && write) {
          throw new AgentError('E_PERMISSION', `readOnly tool "${toolId}" cannot mutate scene state.`, '', toolId);
        }
        const root = tx.stack[0];
        if (root?.sessionToken && root.sessionToken !== execCtx?.sessionToken &&
            (write || toolId === 'tx.commit' || toolId === 'tx.rollback')) {
          throw new AgentError('E_TX_CONFLICT', 'Transaction belongs to a different bridge session.');
        }
        if (root?.explicit && (!root.sessionToken || root.sessionToken === execCtx?.sessionToken)) tx.touchExplicit();
        const invokeFn = () => {
          if (passReqCtx) return fn(reqCtx, ...args);
          if (Number.isInteger(passReqCtxAt)) {
            const callArgs = [...args];
            while (callArgs.length < passReqCtxAt) callArgs.push(undefined);
            callArgs[passReqCtxAt] = reqCtx;
            return fn(...callArgs);
          }
          return fn(...args);
        };
        const result = write
          ? await reqCtx.mutate(toolId, invokeFn, { deep })
          : await invokeFn();
        reqCtx.assertActive();
        ctx.log.push({ source: 'agent', message: toolId, data: { elapsedMs: Math.round(performance.now() - start) } });
        const response = ok(result);
        // Local receipt only. Keep wire JSON and the tool's data schema unchanged.
        if (committedTxId) Object.defineProperty(response, 'committedTxId', { value: committedTxId });
        return response;
      } catch (e) {
        const error = (toolId === 'export.glb' || toolId === 'export.model') && !(e instanceof AgentError)
          ? { ...exportFailure(e), hint: '', toolId } : toErrorObject(e, toolId);
        ctx.log.push({ level: 'error', source: 'agent', message: `${toolId}: ${error.message}` }); ctx.events.emit('error', error);
        return { ok: false, error };
      }
    };
    if (register) toolInvokers.set(toolId, runWithExec);
    return async (...args) => runWithExec(args, null);
  };
  const namespace = (name, raw, opts = {}) => Object.freeze(Object.fromEntries(Object.entries(raw).map(([key, fn]) => [key, wrap(`${name}.${key}`, fn, opts[key] || {})])));
  const scene = namespace('scene', {
    tree: (opts = {}) => {
      const nodes = ctx.scan();
      const allowed = new Set(nodes);
      return nodes.filter(o => !allowed.has(o.parent)).map(o => describe(o, opts, 0, allowed));
    },
    find: (q = {}) => ctx.scan().filter(o => (!q.name || o.name.toLowerCase().includes(String(q.name).toLowerCase())) && (!q.agentId || o.userData.agentId === q.agentId) && (!q.type || o.type === q.type) && (!q.tag || o.userData.tags?.includes(q.tag)) && (!q.materialName || ctx.materialsOf(o).some(m => m.name === q.materialName))).map(o => describe(o, { compact: true })),
    get: () => { throw new AgentError('E_PERMISSION', 'Live scene handles are only exposed inside agent.exec.', "Use agent.scene.info(id), or agent.exec(\"$('obj_1').position.x = 2\")."); },
    info,
    select: (reqCtx, ids) => {
      reqCtx.assertActive();
      if (reqCtx.execCtx?.readOnly) {
        throw new AgentError('E_PERMISSION', 'readOnly context forbids changing scene selection.', '', 'scene.select');
      }
      assertArg(Array.isArray(ids), 'Selection must be an array of agentIds.');
      const uniqueTargets = [];
      const seen = new Set();
      for (const rawId of ids) {
        const target = ctx.node(rawId);
        if (target.userData?.locked) {
          throw new AgentError('E_PERMISSION', `Object '${target.name || rawId}' is locked and cannot be selected.`, '', 'scene.select');
        }
        if (target.userData?.selectable === false) {
          throw new AgentError('E_PERMISSION', `Object '${target.name || rawId}' is not selectable.`, '', 'scene.select');
        }
        if (!seen.has(target)) {
          seen.add(target);
          uniqueTargets.push(target);
        }
      }
      const prevSelection = sm.getSelectedObjects();
      const prevActive = sm.getActiveObject();
      sm.setSelection(uniqueTargets);
      const actualSelected = sm.getSelectedObjects();
      const allSelected = uniqueTargets.every(t => actualSelected.includes(t));
      if (!allSelected) {
        sm.setSelection(prevSelection, prevActive);
        throw new AgentError('E_PERMISSION', 'Selection rejected by SceneManager.', '', 'scene.select');
      }
      return actualSelected.map(o => ctx.ids.assign(o));
    },
    focus: id => { const o = ctx.node(id); app.engine.focusOnObject(o); return { agentId: id }; },
    rename: (id, name) => { assertArg(typeof name === 'string' && name.trim().length > 0 && name.length <= 200, 'Name must be 1–200 characters.'); const o = ctx.node(id); sm.renameObject(o, uniqueName(o, name.trim())); return describe(o, { compact: true }); },
    delete: async (reqCtx, id, opts = {}) => { const o = ctx.node(id); await reqCtx.requireConfirm('Delete object', o.name, { ...opts, targetIdentity: id }); return reqCtx.mutate('Delete object', () => { ctx.detach(o); return { agentId: id, deleted: true }; }); },
    clear: async (reqCtx, opts = {}) => { await reqCtx.requireConfirm('Clear scene', 'Delete all user objects in the scene?', opts); return reqCtx.mutate('Clear scene', () => { const nodes = ctx.scan(); nodes.filter(o => !nodes.includes(o.parent)).forEach(ctx.detach); return { cleared: true }; }); }
  }, Object.fromEntries(['tree', 'find', 'info', 'select', 'focus', 'rename', 'delete', 'clear'].map(k => [k, {
    bucket: 'scene',
    write: k === 'rename',
    passReqCtx: k === 'delete' || k === 'clear' || k === 'select',
  }])));
  const getCameraManager = () => {
    const cm = app.cameraManager || app.engine?.cameraManager || (typeof window !== 'undefined' ? window.cameraManager : null);
    if (!cm) throw new AgentError('E_UNSUPPORTED', 'CameraManager is not available.');
    return cm;
  };
  const getStudio = () => app.studio || (typeof window !== 'undefined' ? window.studio : null);
  const toVec3Object = (value, field) => {
    if (value === undefined || value === null) return undefined;
    if (Array.isArray(value)) {
      assertArg(value.length === 3 && value.every(Number.isFinite), `${field} must be [x,y,z] or {x,y,z}.`);
      return { x: value[0], y: value[1], z: value[2] };
    }
    assertArg(typeof value === 'object' && Number.isFinite(value.x) && Number.isFinite(value.y) && Number.isFinite(value.z), `${field} must be [x,y,z] or {x,y,z}.`);
    return { x: value.x, y: value.y, z: value.z };
  };
  const resolveCameraEntry = (cm, id) => {
    const o = ctx.node(id);
    const entry = cm.getCameraEntry?.(o);
    if (!entry?.group || !entry?.camera) {
      throw new AgentError('E_INVALID_ARG', `Object '${id}' is not a scene camera.`, 'Use agent.camera.list() to inspect scene cameras.');
    }
    return entry;
  };
  const camera = namespace('camera', {
    list: () => {
      const cm = getCameraManager();
      const activeObj = cm.getActiveCameraObject?.() || null;
      return (cm.cameras || []).filter((entry) => entry?.group && entry?.camera).map((entry) => ({
        agentId: ctx.ids.assign(entry.group),
        name: entry.group.name,
        active: entry.group === activeObj,
        lookingThrough: cm.lookingThrough === entry.group,
        position: vec(entry.group.getWorldPosition(new THREE.Vector3())),
        optics: cm.getOptics?.(entry) || null,
        near: entry.camera.near,
        far: entry.camera.far
      }));
    },
    create: (opts = {}) => {
      assertArg(opts && typeof opts === 'object' && !Array.isArray(opts), 'options must be an object.');
      const cm = getCameraManager();
      const createOpts = {};
      if (opts.name !== undefined) {
        assertArg(typeof opts.name === 'string' && opts.name.trim().length > 0 && opts.name.length <= 200, 'name must be 1–200 characters.');
        createOpts.name = opts.name.trim();
      }
      const pos = toVec3Object(opts.position, 'position');
      if (pos) createOpts.position = pos;
      const target = toVec3Object(opts.target, 'target');
      if (target) createOpts.target = target;
      if (opts.focalLength !== undefined || opts.focalLengthMm !== undefined) createOpts.focalLength = opts.focalLength ?? opts.focalLengthMm;
      if (opts.fov !== undefined) createOpts.fov = opts.fov;
      if (opts.sensorWidth !== undefined || opts.sensorWidthMm !== undefined) createOpts.sensorWidth = opts.sensorWidth ?? opts.sensorWidthMm;
      if (opts.sensorHeight !== undefined || opts.sensorHeightMm !== undefined) createOpts.sensorHeight = opts.sensorHeight ?? opts.sensorHeightMm;
      if (opts.sensorFit !== undefined) createOpts.sensorFit = opts.sensorFit;
      if (opts.shiftX !== undefined) createOpts.shiftX = opts.shiftX;
      if (opts.shiftY !== undefined) createOpts.shiftY = opts.shiftY;
      if (opts.focusDistance !== undefined) createOpts.focusDistance = opts.focusDistance;
      if (opts.apertureFstop !== undefined) createOpts.apertureFstop = opts.apertureFstop;
      if (opts.dof !== undefined || opts.dofEnabled !== undefined) createOpts.dof = Boolean(opts.dof ?? opts.dofEnabled);
      if (opts.frameFillRatio !== undefined) createOpts.frameFillRatio = opts.frameFillRatio;
      if (opts.near !== undefined) {
        assertArg(Number.isFinite(opts.near) && opts.near > 0, 'near must be a positive finite number.');
        createOpts.near = opts.near;
      }
      if (opts.far !== undefined) {
        assertArg(Number.isFinite(opts.far) && opts.far > 0, 'far must be a positive finite number.');
        createOpts.far = opts.far;
      }
      if ((createOpts.near ?? 0.1) >= (createOpts.far ?? 2000)) {
        throw new AgentError('E_INVALID_ARG', 'far clipping plane must be greater than near.');
      }
      if (opts.makeActive !== undefined) createOpts.makeActive = Boolean(opts.makeActive);
      const group = cm.createCamera(createOpts);
      if (!group) throw new AgentError('E_UNSUPPORTED', 'Failed to create camera.');
      const entry = cm.getCameraEntry?.(group);
      ctx.changed();
      return {
        agentId: ctx.ids.assign(group),
        name: group.name,
        active: cm.getActiveCameraObject?.() === group,
        optics: entry ? (cm.getOptics?.(entry) || null) : null
      };
    },
    configure: (id, opts = {}) => {
      assertArg(opts && typeof opts === 'object' && !Array.isArray(opts), 'options must be an object.');
      const cm = getCameraManager();
      const entry = resolveCameraEntry(cm, id);
      const studio = getStudio();
      if (studio && typeof studio.configureCamera === 'function' && (typeof window === 'undefined' || window.cameraManager === cm)) {
        const configured = studio.configureCamera(entry.group, opts);
        if (!configured) throw new AgentError('E_INVALID_ARG', 'Invalid camera configuration.', 'Check near/far clipping planes and optical ranges.');
        ctx.changed();
        const cfg = studio.getCameraConfiguration?.(entry.group) || { ...(cm.getOptics?.(entry) || {}), near: entry.camera.near, far: entry.camera.far };
        return { agentId: ctx.ids.assign(entry.group), name: entry.group.name, ...cfg };
      }
      let near = entry.camera.near;
      let far = entry.camera.far;
      if (opts.near !== undefined) {
        assertArg(Number.isFinite(opts.near) && opts.near > 0, 'near must be a positive finite number.');
        near = Math.max(0.001, opts.near);
      }
      if (opts.far !== undefined) {
        assertArg(Number.isFinite(opts.far) && opts.far > 0, 'far must be a positive finite number.');
        far = opts.far;
      }
      assertArg(far > near, 'far clipping plane must be greater than near.');
      const before = { ...(cm.getOptics?.(entry) || {}), near: entry.camera.near, far: entry.camera.far };
      const applySnapshot = (snap) => {
        cm.applyOptics?.(entry, snap, true);
        entry.camera.near = snap.near;
        entry.camera.far = snap.far;
        entry.camera.updateProjectionMatrix();
        entry.helper?.update?.();
        ctx.changed();
      };
      cm.applyOptics?.(entry, opts, true);
      entry.camera.near = near;
      entry.camera.far = far;
      entry.camera.updateProjectionMatrix();
      entry.helper?.update?.();
      const after = { ...(cm.getOptics?.(entry) || {}), near: entry.camera.near, far: entry.camera.far };
      if (opts.recordHistory !== false && sm?.recordExecutedCommand && JSON.stringify(before) !== JSON.stringify(after)) {
        sm.recordExecutedCommand({
          description: opts.description || `Configure Camera: ${entry.group.name}`,
          bytes: 0,
          execute: () => applySnapshot(after),
          undo: () => applySnapshot(before)
        });
      }
      ctx.changed();
      return { agentId: ctx.ids.assign(entry.group), name: entry.group.name, ...after };
    },
    setActive: (id) => {
      const cm = getCameraManager();
      const entry = resolveCameraEntry(cm, id);
      if (!cm.setActiveCamera(entry.group)) throw new AgentError('E_INVALID_ARG', `Failed to set active camera '${id}'.`);
      app.engine?.requestRender?.();
      return { agentId: ctx.ids.assign(entry.group), name: entry.group.name, active: true };
    },
    frame: (id, targetId = null, opts = {}) => {
      assertArg(opts && typeof opts === 'object' && !Array.isArray(opts), 'options must be an object.');
      const cm = getCameraManager();
      const entry = resolveCameraEntry(cm, id);
      let targetObjs = null;
      if (targetId !== null && targetId !== undefined) {
        if (Array.isArray(targetId)) {
          if (targetId.length > 0) {
            targetObjs = targetId.map((tid) => {
              assertArg(typeof tid === 'string' && tid.trim().length > 0, 'targetIds entries must be non-empty agentIds.');
              return ctx.node(tid);
            });
          }
        } else {
          assertArg(typeof targetId === 'string' && targetId.trim().length > 0, 'targetId must be a non-empty agentId, array of agentIds, or null.');
          targetObjs = [ctx.node(targetId)];
        }
      }
      const frameArg = targetObjs ? (targetObjs.length === 1 ? targetObjs[0] : targetObjs) : null;
      const framed = cm.frameSelection(entry, frameArg, { ...opts, recordHistory: false });
      if (!framed) throw new AgentError('E_NOT_FOUND', 'No frameable target object or selection found.', 'Pass a targetId or select a mesh/group first.');
      ctx.changed();
      const assignedTargets = targetObjs ? targetObjs.map((o) => ctx.ids.assign(o)) : null;
      return {
        agentId: ctx.ids.assign(entry.group),
        name: entry.group.name,
        targetId: assignedTargets ? assignedTargets[0] : null,
        ...(assignedTargets && assignedTargets.length > 1 ? { targetIds: assignedTargets } : {}),
        position: vec(entry.group.getWorldPosition(new THREE.Vector3())),
        framed: true
      };
    },
    lookThrough: (id = null) => {
      const cm = getCameraManager();
      if (id === null || id === undefined) {
        const exited = Boolean(cm.exitCameraView?.());
        app.engine?.requestRender?.();
        return { lookingThrough: null, active: false, exited };
      }
      const entry = resolveCameraEntry(cm, id);
      const entered = Boolean(cm.enterCameraView?.(entry.group));
      if (!entered) throw new AgentError('E_UNSUPPORTED', `Failed to enter camera view for '${id}'.`);
      app.engine?.requestRender?.();
      return {
        agentId: ctx.ids.assign(entry.group),
        name: entry.group.name,
        lookingThrough: ctx.ids.assign(entry.group),
        active: true
      };
    }
  }, {
    list: { bucket: 'scene' },
    create: { bucket: 'scene' },
    configure: { bucket: 'scene' },
    setActive: { bucket: 'scene' },
    frame: { bucket: 'scene', write: true },
    lookThrough: { bucket: 'scene' }
  });
  const applyPbr = (m, patch) => {
    assertArg(patch && typeof patch === 'object' && !Array.isArray(patch), 'PBR patch must be an object.');
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'thinWalled') {
        assertArg(typeof value === 'boolean', 'thinWalled must be a boolean.');
        m.userData = { ...(m.userData || {}), thinWalled: value };
        continue;
      }
      const prop = PBR[key]; assertArg(prop, `Unsupported PBR property '${key}'.`, `Supported: ${[...Object.keys(PBR), 'thinWalled'].join(', ')}`);
      if (['color', 'emissive', 'sheenColor'].includes(prop)) { assertArg(typeof value === 'string' && /^#[\da-f]{6}$/i.test(value), `${key} must be #rrggbb.`); m[prop].set(value); }
      else {
        assertArg(Number.isFinite(value), `${key} must be finite.`);
        if (key === 'ior') assertArg(value >= 1 && value <= 2.5, 'ior must be 1–2.5.');
        else if (key === 'thickness') assertArg(value >= 0 && value <= 10, 'thickness must be 0–10.');
        else if (key === 'emissiveIntensity') assertArg(value >= 0, 'emissiveIntensity must be >= 0.');
        else assertArg(value >= 0 && value <= 1, `${key} is outside its valid range.`);
        m[prop] = value;
      }
    }
    const sg = getShaderGraphForMaterial(m);
    const graphUsesAlpha = Boolean(sg && (() => {
      const bsdf = Array.from(sg.nodes.values()).find((n) => n.type === 'PrincipledBSDF');
      return bsdf && (sg.getInputLink(bsdf.id, 'alpha') || (bsdf.props?.alpha !== undefined && Number(bsdf.props.alpha) < 0.999));
    })());
    const hasTransmission = (m.transmission ?? 0) > 0;
    if ('opacity' in patch || 'transmission' in patch) {
      m.transparent = (m.opacity < 1) || hasTransmission || graphUsesAlpha;
    } else if (m.opacity < 1 || hasTransmission || graphUsesAlpha) {
      m.transparent = true;
    }
    m.needsUpdate = true;
    return m;
  };
  const clonePhysicalMaterial = (source) => {
    if (source?.isMeshPhysicalMaterial) {
      const next = source.clone();
      next.userData = { ...(source.userData || {}) };
      rehydrateShaderGraphIfPresent(next, source);
      return next;
    }
    if (source?.isMeshStandardMaterial) {
      const leasedClone = source.clone();
      const next = new THREE.MeshPhysicalMaterial();
      THREE.MeshStandardMaterial.prototype.copy.call(next, leasedClone);
      if (Number.isFinite(source.thickness)) next.thickness = source.thickness;
      next.userData = { ...(source.userData || {}) };
      textureLeaseRegistry.transfer(leasedClone, next);
      leasedClone.dispose();
      rehydrateShaderGraphIfPresent(next, source);
      return next;
    }
    const next = new THREE.MeshPhysicalMaterial();
    if (source) {
      if (source.isMaterial && THREE.Material?.prototype?.copy) {
        try {
          THREE.Material.prototype.copy.call(next, source);
        } catch (_) {}
      }
      for (const key of ['side', 'transparent', 'opacity', 'thickness', 'depthWrite', 'depthTest', 'alphaTest', 'alphaHash', 'polygonOffset', 'polygonOffsetFactor', 'polygonOffsetUnits', 'blending', 'dithering', 'fog', 'toneMapped', 'colorWrite', 'premultipliedAlpha', 'visible', 'name', 'map', 'normalMap', 'normalMapType', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'bumpMap']) {
        if (source[key] !== undefined) next[key] = source[key];
      }
      if (source.color) next.color.copy(source.color);
      if (source.emissive) next.emissive.copy(source.emissive);
      if (source.normalScale) next.normalScale.copy(source.normalScale);
    }
    next.userData = { ...(source?.userData || {}) };
    rehydrateShaderGraphIfPresent(next, source);
    return next;
  };
  const applyCalibratedSpec = (source, calibration, options) => {
    const next = clonePhysicalMaterial(source);
    const { colorLinear, transparent, ...patch } = calibration.spec;
    applyPbr(next, patch);
    if (colorLinear) next.color.setRGB(colorLinear[0], colorLinear[1], colorLinear[2]);
    if (transparent !== undefined) next.transparent = transparent;
    if (options.materialName !== undefined) {
      assertArg(typeof options.materialName === 'string' && options.materialName.length > 0 && options.materialName.length <= 200, 'materialName must be 1–200 characters.');
      next.name = options.materialName;
    }
    next.needsUpdate = true;
    ctx.materials.assign(next);
    return next;
  };
  const transformIngestTexture = async (source, slot, opts) => {
    const invertGreen = slot === 'normal' && opts.normalConvention === 'directx';
    const invertGloss = slot === 'roughness' && opts.roughnessMode === 'glossiness';
    let texture = source.clone();
    try {
      if (invertGreen || invertGloss) {
        assertArg(typeof document !== 'undefined' && typeof document.createElement === 'function', 'Pixel conversion requires the browser document.', 'Use an already-converted OpenGL/roughness texture.');
        const image = source.image;
        assertArg(image && image.width > 0 && image.height > 0, 'Source texture has no decodable image.');
        const canvas = document.createElement('canvas');
        canvas.width = image.width; canvas.height = image.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        assertArg(context, 'Could not create a 2D texture conversion context.');
        context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < pixels.data.length; i += 4) {
          if (invertGreen) pixels.data[i + 1] = 255 - pixels.data[i + 1];
          if (invertGloss) {
            const roughness = 255 - pixels.data[i];
            pixels.data[i] = roughness; pixels.data[i + 1] = roughness; pixels.data[i + 2] = roughness;
          }
        }
        context.putImageData(pixels, 0, 0);
        texture.dispose();
        texture = new THREE.CanvasTexture(canvas);
        texture.name = `${source.name || slot}_${invertGreen ? 'dx_to_gl' : 'gloss_to_rough'}`;
        texture.wrapS = source.wrapS; texture.wrapT = source.wrapT;
        texture.repeat.copy(source.repeat); texture.offset.copy(source.offset); texture.center.copy(source.center);
        texture.rotation = source.rotation; texture.flipY = source.flipY;
        texture.magFilter = source.magFilter; texture.minFilter = source.minFilter;
        texture.generateMipmaps = source.generateMipmaps; texture.anisotropy = source.anisotropy;
      }
    } catch (error) {
      texture.dispose();
      throw error;
    }
    texture.channel = opts.uvChannel ?? source.channel ?? 0;
    assertArg(Number.isInteger(texture.channel) && texture.channel >= 0 && texture.channel <= 3, 'uvChannel must be 0–3.');
    const wraps = { repeat: THREE.RepeatWrapping, clamp: THREE.ClampToEdgeWrapping, mirror: THREE.MirroredRepeatWrapping };
    if (opts.wrap) { assertArg(opts.wrap in wraps, 'wrap must be repeat/clamp/mirror.'); texture.wrapS = texture.wrapT = wraps[opts.wrap]; }
    for (const prop of ['repeat', 'offset']) if (opts[prop]) {
      assertArg(Array.isArray(opts[prop]) && opts[prop].length === 2 && opts[prop].every(Number.isFinite), `${prop} must be [u,v].`);
      texture[prop].fromArray(opts[prop]);
    }
    if (opts.rotation !== undefined) {
      assertArg(Number.isFinite(opts.rotation), 'rotation must be radians.');
      assertArg(slot !== 'normal' || opts.rotation === 0, 'Tangent-space normal UV rotation must remain zero.');
      texture.rotation = opts.rotation;
    }
    texture.flipY = opts.flipY ?? source.flipY;
    texture.colorSpace = ['baseColor', 'emissive'].includes(slot) ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    texture.needsUpdate = true;
    ctx.textures.assign(texture);
    return texture;
  };
  const material = namespace('material', {
    create: (name, pbr = {}) => { const m = applyPbr(new THREE.MeshPhysicalMaterial(), pbr); m.name = String(name || 'Material'); return ctx.materials.assign(m); },
    calibrate: (spec, options = {}) => calibratePBR(spec, options),
    validate: (id, options = {}) => {
      const object = ctx.mesh(id);
      const results = ctx.materialsOf(object).map(material => validatePBRMaterial(material, object.geometry, options));
      return {
        ok: results.length > 0 && results.every(result => result.ok),
        errors: results.flatMap(result => result.errors),
        warnings: results.flatMap(result => result.warnings),
        checks: results.reduce((sum, result) => sum + result.checks, 0),
        materials: ctx.materialsOf(object).map((material, index) => ({ matId: ctx.materials.assign(material), name: material.name, ...results[index] })),
      };
    },
    applySpec: (id, spec, options = {}) => {
      const object = ctx.mesh(id);
      assertArg(options && typeof options === 'object' && !Array.isArray(options), 'options must be an object.');
      const calibration = calibratePBR(spec, options);
      if (!calibration.ok) throw new AgentError('E_INVALID_ARG', `PBR calibration failed: ${calibration.issues.filter(issue => issue.severity === 'error').map(issue => issue.code).join(', ')}`, 'Correct the reported fields before applying.');
      const source = object.userData?.__originalMaterial || object.material;
      const sourceList = source ? (Array.isArray(source) ? source : [source]) : [];
      const slotIndex = options.slotIndex ?? null;
      if (slotIndex !== null) assertArg(Number.isInteger(slotIndex) && slotIndex >= 0 && slotIndex < Math.max(1, sourceList.length), 'slotIndex is outside the material slots.');
      const nextList = sourceList.length ? sourceList.map((material, index) => slotIndex === null || slotIndex === index ? applyCalibratedSpec(material, calibration, options) : material) : [applyCalibratedSpec(null, calibration, options)];
      ctx.setMaterials(object, nextList);
      ctx.changed();
      return { agentId: id, calibration, materials: info(id).materials };
    },
    ingest: async (reqCtx, id, maps, options = {}) => {
      const object = ctx.mesh(id);
      assertArg(maps && typeof maps === 'object' && !Array.isArray(maps) && Object.keys(maps).length > 0, 'maps must be a non-empty object of textureIds.');
      assertArg(options && typeof options === 'object' && !Array.isArray(options), 'options must be an object.');
      assertArg(!options.normalConvention || ['opengl', 'directx'].includes(options.normalConvention), 'normalConvention must be opengl or directx.');
      assertArg(!options.roughnessMode || ['roughness', 'glossiness'].includes(options.roughnessMode), 'roughnessMode must be roughness or glossiness.');
      if (options.materialName !== undefined) assertArg(typeof options.materialName === 'string' && options.materialName.length > 0 && options.materialName.length <= 200, 'materialName must be 1–200 characters.');
      if (Object.values(maps).some(textureId => textureId !== null)) {
        const uvChannel = options.uvChannel ?? 0;
        assertArg(Number.isInteger(uvChannel) && uvChannel >= 0 && uvChannel <= 3, 'uvChannel must be 0–3.');
        assertArg(object.geometry.getAttribute(uvChannel ? `uv${uvChannel}` : 'uv'), 'Requested UV channel does not exist.');
      }
      const created = [];
      try {
        const prepared = {};
        for (const [slot, textureId] of Object.entries(maps)) {
          const prop = SLOTS[slot]; assertArg(prop, `Unsupported map slot '${slot}'.`);
          if (textureId === null) { prepared[prop] = null; continue; }
          const source = ctx.textures.get(textureId);
          assertArg(source, `Texture ${textureId} not found.`);
          const texture = await transformIngestTexture(source, slot, options);
          created.push(texture);
          reqCtx.assertActive();
          prepared[prop] = texture;
        }
        const source = object.userData?.__originalMaterial || object.material;
        const sourceList = source ? (Array.isArray(source) ? source : [source]) : [];
        const slotIndex = options.slotIndex ?? null;
        if (slotIndex !== null) assertArg(Number.isInteger(slotIndex) && slotIndex >= 0 && slotIndex < Math.max(1, sourceList.length), 'slotIndex is outside the material slots.');
        const bumpScale = options.bumpScale;
        if (bumpScale !== undefined) assertArg(Number.isFinite(bumpScale) && bumpScale >= 0 && bumpScale <= 10, 'bumpScale must be in [0,10].');
        const nextList = sourceList.length ? sourceList.map((material, index) => {
          if (slotIndex !== null && slotIndex !== index) return material;
          const next = clonePhysicalMaterial(material);
          Object.assign(next, prepared);
          if (bumpScale !== undefined) next.bumpScale = bumpScale;
          if (options.materialName !== undefined) next.name = String(options.materialName);
          next.needsUpdate = true;
          ctx.materials.assign(next);
          return next;
        }) : [applyCalibratedSpec(null, calibratePBR({ baseColor: '#ffffff', metalness: 0, roughness: 0.5 }), options)];
        if (!sourceList.length) Object.assign(nextList[0], prepared);
        ctx.setMaterials(object, nextList);
        ctx.changed();
        return { agentId: id, maps: Object.fromEntries(Object.keys(maps).map(slot => [slot, prepared[SLOTS[slot]] ? ctx.textures.assign(prepared[SLOTS[slot]]) : null])), materials: info(id).materials };
      } catch (error) {
        for (const texture of created) texture.dispose();
        throw error;
      }
    },
    assign: (id, matId) => { const o = ctx.mesh(id), m = ctx.materials.get(matId); if (!m) throw new AgentError('E_NOT_FOUND', `Material ${matId} not found.`); ctx.setMaterials(o, [m]); return { agentId: id, matId }; },
    set: (id, patch) => {
      const o = ctx.mesh(id);
      const mats = ctx.materialsOf(o).map(m => {
        const clone = clonePhysicalMaterial(m);
        applyPbr(clone, patch);
        ctx.materials.assign(clone);
        return clone;
      });
      ctx.setMaterials(o, mats); return info(id).materials;
    },
    listMaps: id => Object.fromEntries(Object.entries(SLOTS).map(([key, slot]) => [key, ctx.materialsOf(ctx.mesh(id)).map(m => m[slot] ? { textureId: ctx.textures.assign(m[slot]), name: m[slot].name } : null)])),
    setMap: (id, slot, textureId, opts = {}) => {
      const key = SLOTS[slot]; assertArg(key, `Unsupported map slot '${slot}'.`);
      const source = textureId === null ? null : ctx.textures.get(textureId);
      if (textureId !== null && !source) throw new AgentError('E_NOT_FOUND', `Texture ${textureId} not found.`);
      const texture = source?.clone();
      if (texture) {
        texture.channel = opts.uvChannel ?? 0; assertArg(Number.isInteger(texture.channel) && texture.channel >= 0 && texture.channel <= 3, 'uvChannel must be 0–3.');
        assertArg(ctx.mesh(id).geometry.getAttribute(texture.channel ? `uv${texture.channel}` : 'uv'), 'Requested UV channel does not exist.');
        const wraps = { repeat: THREE.RepeatWrapping, clamp: THREE.ClampToEdgeWrapping, mirror: THREE.MirroredRepeatWrapping };
        if (opts.wrap) { assertArg(opts.wrap in wraps, 'wrap must be repeat/clamp/mirror.'); texture.wrapS = texture.wrapT = wraps[opts.wrap]; }
        for (const prop of ['repeat', 'offset']) if (opts[prop]) { assertArg(opts[prop].length === 2 && opts[prop].every(Number.isFinite), `${prop} must be [u,v].`); texture[prop].fromArray(opts[prop]); }
        if (opts.rotation !== undefined) {
          assertArg(Number.isFinite(opts.rotation), 'rotation must be radians.');
          if (slot === 'normal') {
            assertArg(Math.abs(opts.rotation) <= 1e-6, 'Normal map rotation is unsupported without tangent-space transform.');
          }
          texture.rotation = opts.rotation;
        }
        texture.flipY = opts.flipY ?? source.flipY ?? true; texture.colorSpace = ['baseColor', 'emissive'].includes(slot) ? THREE.SRGBColorSpace : THREE.NoColorSpace; texture.needsUpdate = true; ctx.textures.assign(texture);
      }
      const o = ctx.mesh(id); ctx.setMaterials(o, ctx.materialsOf(o).map(m => { const clone = m.clone(); clone[key] = texture || null; clone.needsUpdate = true; rehydrateShaderGraphIfPresent(clone, m); ctx.materials.assign(clone); return clone; }));
      return { agentId: id, slot, textureId: texture ? ctx.textures.assign(texture) : null };
    }
  }, Object.fromEntries(['create', 'assign', 'set', 'setMap', 'applySpec', 'ingest'].map(k => [k, { passReqCtx: k === 'ingest', write: true, bucket: 'scene' }])));
  ctx.screenshot = async ({ width, height, format = 'png', viewportOnly = true } = {}) => {
    if (!viewportOnly) throw new AgentError('E_UNSUPPORTED', 'Full DOM screenshots require the browser tool.', 'Use viewportOnly:true or a browser screenshot.');
    assertArg(['png', 'jpeg', 'webp'].includes(format), 'format must be png, jpeg or webp.');
    const { engine } = app;
    const { renderer, scene, camera, rasterRenderer } = engine;
    const source = renderer.domElement;
    const w = width ?? source.width, h = height ?? Math.round(w * source.height / source.width);
    assertArg(Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= 4096 && h <= 4096, 'Screenshot dimensions must be 1–4096.');
    const canvas = document.createElement('canvas');
    const viewport = renderer.getViewport?.(new THREE.Vector4());
    const scissor = renderer.getScissor?.(new THREE.Vector4());
    const clipped = renderer.getScissorTest?.();
    const target = renderer.getRenderTarget?.();
    const hidden = [];
    try {
      scene.traverse(obj => {
        if (obj.visible && isCaptureOverlay(obj)) { hidden.push(obj); obj.visible = false; }
      });
      scene.updateMatrixWorld(true);
      engine.markShadowDirty?.();
      const dpr = renderer.getPixelRatio?.() || 1;
      renderer.setRenderTarget?.(null);
      renderer.setScissorTest?.(false);
      renderer.setViewport?.(0, 0, source.width / dpr, source.height / dpr);
      if (rasterRenderer && rasterRenderer.preset !== 'fast' && rasterRenderer.postProcessing?.enabled) {
        rasterRenderer.renderFrame({ scene, camera, hideHelpers: true });
      } else {
        if (renderer.autoClear === false) renderer.clear?.();
        renderer.render(scene, camera);
      }
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(source, 0, 0, w, h);
      return canvas.toDataURL('image/' + format, .88);
    } finally {
      canvas.width = canvas.height = 0;
      for (const obj of hidden) obj.visible = true;
      if (target !== undefined) renderer.setRenderTarget(target);
      if (viewport) renderer.setViewport(viewport);
      if (scissor) renderer.setScissor(scissor);
      if (clipped !== undefined) renderer.setScissorTest(clipped);
      engine.requestRender?.();
    }
  };
  const observe = namespace('observe', {
    screenshot: ctx.screenshot,
    inspectSheet: (reqCtx, opts) => createInspectTools(reqCtx).inspectSheet(opts),
    logs: opts => ctx.log.query(opts),
    state: () => {
      const activeObj = sm.getActiveObject();
      return {
        activePanel: ctx.ui.activePanel(),
        selection: sm.getSelectedObjects().map(o => ctx.ids.assign(o)),
        activeObjectId: activeObj ? ctx.ids.assign(activeObj) : null,
        activeObjectName: activeObj ? (activeObj.name || null) : null,
        mode: app.sculptMode?.isActive ? 'sculpt' : app.editMode?.isActive ? 'edit' : 'object',
        dirty: sm.canUndo(),
        objectCount: ctx.scan().length,
        fps: Number(document.getElementById('stat-fps')?.textContent) || 0,
      };
    },
    performance: () => ({ fps: Number(document.getElementById('stat-fps')?.textContent) || 0, drawCalls: app.engine.renderer.isWebGPURenderer ? app.engine.renderer.info.render.drawCalls : app.engine.renderer.info.render.calls, tris: app.engine.renderer.info.render.triangles, textures: app.engine.renderer.info.memory.textures, gpuMemMB: null })
  }, { inspectSheet: { passReqCtx: true } });
  // Keep tool discovery synchronous. Only the first UV/decal request needs
  // the agent adapter. The editor's synchronous UV tools stay ready at boot.
  let uvDecal;
  const surfaceNamespace = (name, opts) => {
    const method = key => async (reqCtx, ...args) => {
      if (!uvDecal) {
        if (name === 'uv' && opts[key].bucket === 'scene') reqCtx = guardUVWrite(ctx, reqCtx, args[0]);
        const epoch = sm._sceneEpoch;
        const adapter = await import('./agent-uv-decal.js').catch(() => null);
        reqCtx.assertActive();
        if (epoch !== sm._sceneEpoch) throw new AgentError('E_CANCELLED', 'Scene changed while loading UV tools.');
        reqCtx.assertUVWrite?.();
        if (!adapter) throw dependencyError('UV and decal tools');
        uvDecal ??= adapter.createUvDecalTools(ctx);
      }
      return uvDecal[name][key](reqCtx, ...args);
    };
    return namespace(name, Object.fromEntries(Object.keys(opts).map(key => [key, method(key)])), opts);
  };
  const uv = surfaceNamespace('uv', {
    list: { passReqCtx: true },
    diagnose: { passReqCtx: true },
    unwrap: { passReqCtx: true, bucket: 'scene' },
    project: { passReqCtx: true, bucket: 'scene' },
    pack: { passReqCtx: true, bucket: 'scene' },
    transform: { passReqCtx: true, bucket: 'scene' },
    selectRegion: { passReqCtx: true },
  });
  const decal = surfaceNamespace('decal', { project: { passReqCtx: true, bucket: 'scene' } });
  const editMod = createEditAndModifierTools(ctx);
  const edit = namespace('edit', editMod.edit, Object.fromEntries(
    Object.keys(editMod.edit).map(k => [k, { passReqCtx: true, bucket: k === 'status' ? null : 'scene' }])
  ));
  const modifier = namespace('modifier', editMod.modifier, Object.fromEntries(
    Object.keys(editMod.modifier).map(k => [k, { passReqCtx: true, bucket: (k === 'types' || k === 'list' || k === 'evaluate') ? null : 'scene' }])
  ));
  const cadRaw = createCadTools(ctx);
  const cad = namespace('cad', cadRaw, Object.fromEntries(
    Object.keys(cadRaw).map(k => [k, { passReqCtx: true, bucket: (k === 'status' || k === 'inspect' || k === 'exportStep') ? null : 'scene' }])
  ));
  const shaderRaw = createShaderTools(ctx);
  const shader = namespace('shader', shaderRaw, Object.fromEntries(
    Object.keys(shaderRaw).map(k => [k, { passReqCtx: true, bucket: (k === 'listNodeTypes' || k === 'inspect') ? null : 'scene' }])
  ));
  const paintBakeRaw = createPaintAndBakeTools(ctx);
  const paintLayer = namespace('paintLayer', paintBakeRaw.paintLayer, Object.fromEntries(
    Object.keys(paintBakeRaw.paintLayer).map(k => [k, { passReqCtx: true, bucket: (k === 'status' || k === 'list') ? null : 'scene' }])
  ));
  const bake = namespace('bake', paintBakeRaw.bake, Object.fromEntries(
    Object.keys(paintBakeRaw.bake).map(k => [k, { passReqCtx: true, bucket: k === 'listModes' ? null : 'scene' }])
  ));
  const assets = namespace('assets', createAssetTools(ctx), {
    importURL: { bucket: 'assets', passReqCtxAt: 2 },
    importFiles: { bucket: 'assets', passReqCtxAt: 1 },
    loadTexture: { bucket: 'assets', passReqCtxAt: 2 },
    delete: { bucket: 'assets', passReqCtxAt: 2 },
  });
  const animation = createAnimationTools(ctx);
  const anim = namespace('anim', { ...animation, mixer: () => { throw new AgentError('E_PERMISSION', 'Live mixers cannot be serialized through the agent API.', 'Use anim.play, pause, seek, blend and stop.'); } }, { retarget: { write: true, bucket: 'scene' } });
  const tutorial = namespace('tutorial', createTutorialTools(ctx), { export: { passReqCtxAt: 1 } });
  const uiRaw = Object.fromEntries(['list', 'click', 'setValue', 'openPanel', 'closePanel', 'activePanel', 'waitFor', 'shortcut', 'highlight', 'status'].map(k => [k, ctx.ui[k].bind(ctx.ui)]));
  const ui = namespace('ui', uiRaw, { click: { passReqCtxAt: 2 }, shortcut: { passReqCtxAt: 2 }, setValue: { write: true } });
  const docs = namespace('docs', { get: id => ctx.manifest.docs.get(id), search: query => ctx.manifest.docs.search(query), all: () => ctx.manifest.docs.all() });
  const txApi = namespace('tx', {
    begin: (reqCtx, label) => {
      if (busy || tx.open) throw new AgentError('E_TX_CONFLICT', 'A write is in progress.');
      return tx.begin(label, { explicit: true, deep: true, sessionToken: reqCtx.execCtx?.sessionToken }).txId;
    },
    commit: id => { if (busy) throw new AgentError('E_TX_CONFLICT', 'A write is in progress.'); return tx.commit(id); },
    rollback: id => { if (busy) throw new AgentError('E_TX_CONFLICT', 'A write is in progress.'); return tx.rollback(id); }, list: () => tx.list()
  }, { begin: { passReqCtx: true } });
  const util = namespace('util', {
    hash: value => fnv1a(stableStringify(value)),
    raycast: ({ x, y }) => { assertArg(Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 1 && Math.abs(y) <= 1, 'x,y must be normalized viewport coordinates -1..1.'); const ray = new THREE.Raycaster(); ray.setFromCamera(new THREE.Vector2(x, y), app.engine.camera); return ray.intersectObjects(ctx.scan(), false).map(hit => ({ agentId: ctx.ids.assign(hit.object), point: vec(hit.point), normal: vec(hit.face?.normal), distance: hit.distance, faceIndex: hit.faceIndex })); }
  });
  const allowedDomains = ['cdn.jsdelivr.net', 'raw.githubusercontent.com', 'assets.mixamo.com', 'models.readyplayer.me', 'raw.githack.com'];
  let proxy = false;
  if (typeof fetch === 'function') {
    fetch('/api/agent/allowlist')
      .then((response) => (response.ok ? response.json() : null))
      .then((result) => {
        if (result?.ok) {
          proxy = true;
          allowedDomains.splice(0, allowedDomains.length, ...(result.data.allowedDomains || allowedDomains));
        }
      })
      .catch(() => {});
  }
  const history = namespace('history', {
    snapshot: () => {
      const snap = app.historyBus?.getSnapshot?.();
      if (!snap) {
        return {
          undoCount: sm.undoStack?.length || 0,
          redoCount: sm.redoStack?.length || 0,
          currentIndex: sm.undoStack?.length || 0,
          items: []
        };
      }
      return {
        ...snap,
        items: Array.isArray(snap.items) ? snap.items.map(({ command: _cmd, ...rest }) => rest) : []
      };
    },
    jumpTo: (index) => {
      if (busy) throw new AgentError('E_TX_CONFLICT', 'Write in progress.');
      assertArg(Number.isInteger(index) && index >= 0, 'index must be a non-negative integer.');
      let result;
      if (app.historyBus && typeof app.historyBus.jumpTo === 'function') {
        result = app.historyBus.jumpTo(index);
      } else {
        const undoLen = Array.isArray(sm.undoStack) ? sm.undoStack.length : 0;
        const redoLen = Array.isArray(sm.redoStack) ? sm.redoStack.length : 0;
        const target = Math.min(index, undoLen + redoLen);
        let moved = 0;
        if (target < undoLen) {
          for (let i = 0; i < undoLen - target; i++) {
            if (sm.canUndo?.() === false) break;
            sm.undo?.();
            moved++;
          }
        } else if (target > undoLen) {
          for (let i = 0; i < target - undoLen; i++) {
            if (sm.canRedo?.() === false) break;
            sm.redo?.();
            moved++;
          }
        }
        result = {
          moved,
          undoCount: sm.undoStack?.length || 0,
          redoCount: sm.redoStack?.length || 0
        };
      }
      ctx.changed();
      const snap = app.historyBus?.getSnapshot?.() || {
        undoCount: sm.undoStack?.length || 0,
        redoCount: sm.redoStack?.length || 0,
        currentIndex: sm.undoStack?.length || 0
      };
      return {
        ...result,
        currentIndex: snap.currentIndex,
        undoCount: snap.undoCount,
        redoCount: snap.redoCount,
        usedBytes: snap.usedBytes ?? 0,
        maxBytes: snap.maxBytes ?? (sm.maxHistoryBytes || 0)
      };
    },
    memory: () => app.historyBus?.getMemoryStats?.() || { usedBytes: 0, maxBytes: sm.maxHistoryBytes || 0, ratio: 0 },
    clear: () => {
      if (busy) throw new AgentError('E_TX_CONFLICT', 'Write in progress.');
      if (app.historyBus && typeof app.historyBus.clearHistory === 'function') {
        app.historyBus.clearHistory();
      } else {
        sm.clearHistory?.();
      }
      ctx.changed();
      return { cleared: true };
    }
  }, { jumpTo: { bucket: 'scene' }, clear: { bucket: 'scene' } });
  const render = namespace('render', {
    pathtrace: async (reqCtx, opts = {}) => {
      assertArg(opts && typeof opts === 'object' && !Array.isArray(opts), 'options must be an object.');
      const samples = opts.samples ?? 32;
      assertArg(Number.isInteger(samples) && samples >= 1 && samples <= 256, 'samples must be an integer between 1 and 256.');
      const tonemap = opts.tonemap ?? 'auto';
      assertArg(['auto', 'agx', 'aces', 'neutral', 'linear', 'false_color'].includes(tonemap), 'tonemap must be auto, agx, aces, neutral, linear, or false_color.');
      const engine = opts.engine ?? 'auto';
      assertArg(['auto', 'webgpu', 'rust'].includes(engine), 'engine must be auto, webgpu, or rust.');
      if (!app.pathTraceRender) {
        const { PathTraceRenderManager } = await import('../render/pathtrace-render.js');
        reqCtx.assertActive();
        app.pathTraceRender = new PathTraceRenderManager(app);
      }
      const ptr = app.pathTraceRender;
      const res = await ptr.render({ ...opts, samples, tonemap, engine });
      if (!res) {
        throw new AgentError('E_NOT_FOUND', 'Path-traced render returned no image.', 'Ensure the scene has visible meshes and render was not cancelled.');
      }
      return {
        width: res.width,
        height: res.height,
        samples: res.samples ?? samples,
        engine: res.engine || engine,
        tonemap,
        ms: res.ms ?? 0,
        meshCount: res.meshCount ?? 0,
        dataUrl: res.dataUrl
      };
    },
    setShading: (mode) => {
      assertArg(['solid', 'wireframe', 'material', 'rendered'].includes(mode), 'mode must be solid, wireframe, material, or rendered.');
      if (typeof app.setShadingMode !== 'function') {
        throw new AgentError('E_UNSUPPORTED', 'setShadingMode is not available.');
      }
      app.setShadingMode(mode);
      return { mode };
    },
    setLookDev: (opts = {}) => {
      assertArg(opts && typeof opts === 'object' && !Array.isArray(opts), 'options must be an object.');
      if (opts.preset !== undefined) {
        assertArg(['fast', 'studio', 'cinematic'].includes(opts.preset), 'preset must be fast, studio, or cinematic.');
        app.engine?.rasterRenderer?.setPreset?.(opts.preset);
      }
      if (opts.falseColor !== undefined) {
        assertArg(typeof opts.falseColor === 'boolean', 'falseColor must be a boolean.');
        app.preferredPathTraceTonemap = opts.falseColor ? 'false_color' : 'auto';
      }
      if (opts.fastOrbit !== undefined) {
        assertArg(typeof opts.fastOrbit === 'boolean', 'fastOrbit must be a boolean.');
        app.engine?.viewportGovernor?.setEnabled?.(opts.fastOrbit);
      }
      app.shadingPopover?._updateActiveStates?.();
      sm.requestRender?.();
      app.engine?.requestRender?.();
      return {
        preset: app.engine?.rasterRenderer?.preset || 'fast',
        falseColor: app.preferredPathTraceTonemap === 'false_color',
        fastOrbit: Boolean(app.engine?.viewportGovernor?.enabled)
      };
    }
  }, { pathtrace: { passReqCtx: true, bucket: 'assets' }, setShading: { bucket: 'scene' }, setLookDev: { bucket: 'scene' } });
  const getCloudClient = () => app.cloud || (typeof window !== 'undefined' ? window.cloudClient : null);
  const getCommandRegistry = () => app.commandRegistry || (typeof window !== 'undefined' ? window.commandRegistry : null);
  const getTrustedEmbedOrigins = () => {
    const raw = (typeof window !== 'undefined' && Array.isArray(window.__WBS_TRUSTED_EMBED_ORIGINS__))
      ? window.__WBS_TRUSTED_EMBED_ORIGINS__ : [];
    return raw;
  };
  const cloudExportBundle = createCloudExportTools(ctx, {
    getCloudClient,
    getRegistry: getCommandRegistry,
    getTrustedEmbedOrigins,
  });
  const exportNs = namespace('export', {
    glb: async (opts = {}, reqCtx) => {
      assertArg(opts && typeof opts === 'object' && !Array.isArray(opts), 'options must be an object.');
      const supported = ['compression', 'meshoptLevel', 'webpQuality', 'maxTextureSize', 'lossyDataMaps', 'includeBase64'];
      if (!reqCtx.execCtx) supported.push('signal', 'deadlineAtMs');
      assertArg(Object.keys(opts).every(key => supported.includes(key)), 'Unknown GLB export option.');
      if (opts.includeBase64 !== undefined) assertArg(typeof opts.includeBase64 === 'boolean', 'includeBase64 must be a boolean.');
      const { signal, deadlineAtMs } = reqCtx.execCtx || opts;
      const { compression = 'auto', meshoptLevel = 'medium', webpQuality = 0.85,
        maxTextureSize, lossyDataMaps = false } = opts;
      const out = await cloudExportBundle.exportExt.model({
        format: 'glb',
        compression,
        meshoptLevel,
        webpQuality,
        maxTextureSize,
        lossyDataMaps,
        includeBase64: opts.includeBase64,
        ...(!reqCtx.execCtx ? { signal, deadlineAtMs } : {}),
      }, reqCtx);
      return {
        filename: out.filename || 'blender_export.glb',
        sizeBytes: out.sizeBytes || 0,
        compressionStats: out.compressionStats || null,
        ...(opts.includeBase64 === false ? {} : { base64: out.content }),
      };
    },
    formats: cloudExportBundle.exportExt.formats,
    model: cloudExportBundle.exportExt.model,
  }, {
    glb: { passReqCtxAt: 1, bucket: 'assets' },
    formats: { passReqCtxAt: 1, bucket: null },
    model: { passReqCtxAt: 1, bucket: 'assets' },
  });
  const cloud = namespace('cloud', cloudExportBundle.cloud, Object.fromEntries(
    Object.keys(cloudExportBundle.cloud).map(k => [k, {
      passReqCtxAt: ['status', 'listProjects', 'listAssets'].includes(k) ? 0 : (['saveProject', 'deleteProject', 'deleteAsset'].includes(k) ? 2 : 1),
      bucket: ['status', 'listProjects', 'getProject', 'listAssets'].includes(k) ? null : 'assets',
    }])
  ));
  const embed = namespace('embed', cloudExportBundle.embed, Object.fromEntries(
    Object.keys(cloudExportBundle.embed).map(k => [k, {
      passReqCtxAt: k === 'validateUrl' ? 1 : 2,
      bucket: null,
    }])
  ));
  const physicsRaw = createPhysicsTools(ctx);
  const physics = namespace('physics', physicsRaw, Object.fromEntries(
    Object.keys(physicsRaw).map(k => [k, { passReqCtx: true, bucket: (k === 'status' || k === 'listJoints') ? null : 'scene' }])
  ));
  const timelineRaw = createTimelineTools(ctx);
  const timeline = namespace('timeline', timelineRaw, Object.fromEntries(
    Object.keys(timelineRaw).map(k => [k, { passReqCtx: true, bucket: ['status', 'listKeyframes', 'getCurve', 'evalCurve', 'listActions', 'listNla', 'listDrivers'].includes(k) ? null : 'scene' }])
  ));
  const rigRaw = createRigTools(ctx);
  const rig = namespace('rig', rigRaw, Object.fromEntries(
    Object.keys(rigRaw).map(k => [k, { passReqCtx: true, bucket: ['status', 'listBones', 'listPoses', 'inspectWeights', 'inspectSpringBones'].includes(k) ? null : 'scene' }])
  ));
  const diagBundle = createDiagnosticsTools();
  const sceneIntelBundle = createSceneIntelTools();
  const mergedDiag = { ...diagBundle.diag, ...sceneIntelBundle.diag };
  const diag = namespace('diag', mergedDiag, Object.fromEntries(
    Object.keys(mergedDiag).map(k => [k, { passReqCtx: true, bucket: k === 'repairMesh' ? 'scene' : null }])
  ));
  const lod = namespace('lod', diagBundle.lod, Object.fromEntries(
    Object.keys(diagBundle.lod).map(k => [k, { passReqCtx: true, bucket: k === 'status' ? null : 'scene' }])
  ));
  const collection = namespace('collection', diagBundle.collection, Object.fromEntries(
    Object.keys(diagBundle.collection).map(k => [k, { passReqCtx: true, bucket: k === 'tree' ? null : 'scene' }])
  ));
  const videoLookDevBundle = createVideoLookDevTools(ctx, { getStudio });
  const video = namespace('video', videoLookDevBundle.video, Object.fromEntries(
    Object.keys(videoLookDevBundle.video).map(k => [k, { passReqCtx: true, bucket: k === 'render' ? 'assets' : null }])
  ));
  const lookdev = namespace('lookdev', videoLookDevBundle.lookdev, Object.fromEntries(
    Object.keys(videoLookDevBundle.lookdev).map(k => [k, { passReqCtx: true, bucket: k === 'apply' ? 'scene' : null }])
  ));
  const preferences = namespace('preferences', {
    get: () => app.userPreferences?.getAll?.() || {},
    update: (patch = {}) => {
      assertArg(patch && typeof patch === 'object' && !Array.isArray(patch), 'patch must be a plain object.');
      app.userPreferences?.update?.(patch);
      return app.userPreferences?.getAll?.() || {};
    }
  });
  const community = namespace('community', {
    list: async (opts = {}) => {
      assertArg(opts === undefined || opts === null || (typeof opts === 'object' && !Array.isArray(opts)), 'options must be an object.');
      const mod = await import('../cloud/community-seed.js');
      return { items: mod.mergeCommunityItems([], opts || {}) };
    }
  });
  // Bind async mesh/image work to the calling request, never to shared mutable state.
  const sculptTools = createSculptTools(ctx);
  const scopedTools = domain => Object.freeze(Object.fromEntries(
    Object.keys(sculptTools[domain]).map(key => [key, wrap(`${domain}.${key}`,
      (reqCtx, ...args) => createSculptTools(reqCtx)[domain][key](...args),
      { passReqCtx: true, bucket: key === 'diagnose' ? null : 'scene' })])
  ));
  const sculpt = scopedTools('sculpt');
  const paint = scopedTools('paint');
  const object = createObjectTools(ctx, { wrap, describe, uniqueName, vec, tx });
  const session = Object.freeze({ id: `session_${crypto.randomUUID()}`, token: crypto.randomUUID(), user: 'local', startedAt: new Date().toISOString(), confirm: wrap('session.confirm', ctx.confirm) });
  const agent = { version: '1.0.0', session, scene, object, camera, assets, material, shader, paintLayer, bake, uv, decal, edit, modifier, cad, anim, ui, observe: Object.freeze({ ...observe, events: Object.freeze({ on: (event, callback) => { assertArg(typeof callback === 'function', 'Event listener must be a function.'); ctx.log.push({ source: 'agent', message: `observe.events.on(${event})` }); return ctx.events.on(event, callback); } }) }), docs, tx: txApi, tutorial, util,
    history, render, export: exportNs, cloud, embed, physics, timeline, rig, diag, lod, collection, video, lookdev, preferences, community, sculpt, paint,
    undo: wrap('undo', (reqCtx) => { if (reqCtx?.execCtx?.readOnly) throw new AgentError('E_PERMISSION', 'readOnly context forbids undo.', '', 'undo'); if (busy) throw new AgentError('E_TX_CONFLICT', 'Write in progress.'); return tx.undo(reqCtx?.execCtx?.expectedUndoTxId); }, { passReqCtx: true }),
    redo: wrap('redo', (reqCtx) => { if (reqCtx?.execCtx?.readOnly) throw new AgentError('E_PERMISSION', 'readOnly context forbids redo.', '', 'redo'); if (busy) throw new AgentError('E_TX_CONFLICT', 'Write in progress.'); return tx.redo(); }, { passReqCtx: true }),
    caps: wrap('caps', async (opts = {}) => ({ version: '1.0.0', buildHash: fnv1a(JSON.stringify(ctx.manifest.tools().map(t => t.id))), features: { gltf: true, fbx: true, obj: true, draco: true, ktx2: false, exr: true, hdr: true, uvUnwrap: ['smart', 'cube', 'xatlas', 'lscm', 'conformal'], uvDiagnose: true, decal: true, edit: true, modifier: true, cad: true, shaderGraph: true, paintLayers: true, textureBake: ['ao', 'normal', 'worldNormal', 'position', 'curvature', 'combined', 'thickness', 'cavity'], timeline: true, rig: true, vrmSpringBone: true, meshRepair: true, lod: true, collections: true, videoRender: true, lookDevContract: true, multiFormatExport: true, cloudControl: true, embedShare: true, physicsJoints: ['revolute', 'fixed'], rustMeshKernel: true, rustRenderKernel: true, rustMocapKernel: true, morph: true, skeleton: true, retarget: true, videoExport: true, screenshot: true, inspectSheet: true, undo: true, proxy, execIsolation: 'worker-csp', execAddons: false, execLiveHandles: 'mirrored', execStudioMethods: ['addGroup', 'addCube', 'addSphere', 'addPlane', 'addCylinder', 'addCone', 'addTorus', 'sampleContour', 'addExtrude', 'addSweep', 'addLathe', 'addSurfaceGrid', 'addLoft', 'sampleCurve3D', 'createCurve3D', 'addInstancedMesh', 'scatterOnCurve', 'scatter', 'boolean', 'applyProceduralPBR', 'exportModel', 'inspectSceneBudget', 'calibratePBR', 'validatePBRMaterial', 'indexGeometry', 'mergeMeshes', 'modifyGeometry', 'clearScene', 'setColor', 'setEmissive', 'getObject'], glbCompression: ['KHR_mesh_quantization', 'EXT_texture_webp', 'EXT_meshopt_compression'], falseColor: true, thinWalledGlass: true, sseStreaming: true, unifiedHistory: true, sculpt: true, paint: true, inspect: true }, tools: opts.summaryOnly ? ctx.manifest.tools().map(t => ({ id: t.id, summary: t.summary ?? t.description })) : ctx.manifest.tools(), shortcuts: SHORTCUTS, limits: { maxUploadMB: 50, maxTextureSize: app.engine.renderer.capabilities?.maxTextureSize || app.engine.renderer.backend?.device?.limits?.maxTextureDimension2D || 8192, maxObjects: 5000, allowedDomains }, audit: await ctx.manifest.audit(opts) }))
  };
  const runExec = (code, opts = {}, execCtx = null) =>
    executeIsolated(code, opts, createScopedCtx(execCtx), tx, wrap, describe, () => busy, value => { busy = value; });
  agent.exec = (code, opts = {}) => runExec(code, opts, null);
  toolInvokers.set('exec', (args = [], execCtx = null) => runExec(args[0], args[1] || {}, execCtx));
  Object.defineProperty(agent, '_invokeWithContext', {
    value: (toolId, args = [], execCtx = null) => {
      const invoker = toolInvokers.get(toolId);
      if (typeof invoker === 'function') {
        return invoker(Array.isArray(args) ? args : [args], execCtx);
      }
      const parts = String(toolId || '').split('.');
      let owner = agent;
      for (let i = 0; i < parts.length - 1; i += 1) owner = owner?.[parts[i]];
      const fn = owner?.[parts[parts.length - 1]];
      if (typeof fn !== 'function') {
        throw new AgentError('E_NOT_FOUND', `Agent method '${toolId}' was not found.`, '', toolId);
      }
      return Array.isArray(args) ? fn(...args) : fn(args);
    },
    enumerable: false,
  });
  Object.defineProperty(agent, '_identityLookup', { value: Object.freeze({ get: id => ctx.ids.get(id) }) });
  Object.defineProperty(agent, '_tx', { value: tx, enumerable: false });
  // Bootstrap the registry without enumerating live controls and generating
  // hundreds of UI docs. Keep docs.all() intact for interactive discovery.
  Object.defineProperty(agent, '_registryDefinitions', {
    value: () => API_TOOL_DEFS.map(({ id, kind, description, params, agentCallable, browserOnly, requiresConfirm }) =>
      ({ id, kind, description, params: structuredClone(params), agentCallable, browserOnly, requiresConfirm })),
  });
  ctx.ui.init();
  for (const key of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[key].bind(console);
    console[key] = (...args) => { ctx.log.push({ level: key, source: 'app', message: args.map(a => typeof a === 'string' ? a : (a?.message || String(a))).join(' ') }); original(...args); };
  }
  window.addEventListener('error', e => { ctx.log.push({ level: 'error', source: 'app', message: e.message }); ctx.events.emit('error', { message: e.message }); });
  window.addEventListener('unhandledrejection', e => ctx.log.push({ level: 'error', source: 'app', message: e.reason?.message || String(e.reason) }));
  ['objectAdded', 'objectRemoved', 'hierarchyChanged', 'selectionChanged'].forEach(event => sm.on(event, () => ctx.events.emit('scene:change', { source: 'app', event })));
  ctx.ui.status('Ready — API v1.0.0', { ttl: 3500 });
  return Object.freeze(agent);
}

export const ALLOWED_NEW_NODE_TYPES = new Set([
  'Mesh', 'InstancedMesh', 'Group', 'Object3D', 'Bone',
  'PointLight', 'DirectionalLight', 'SpotLight', 'HemisphereLight', 'AmbientLight'
]);

export function validateExecNodes(nodes, before = new Map()) {
  const uuids = new Set();
  for (const n of nodes) {
    assertArg(n && typeof n.uuid === 'string' && !uuids.has(n.uuid), 'Invalid or duplicated object UUID.');
    uuids.add(n.uuid);
    const prevNode = before.get(n.uuid);
    if (prevNode && prevNode.type !== n.type) {
      throw new AgentError('E_INVALID_ARG', `exec cannot change existing object "${prevNode.name}" type from ${prevNode.type} to ${n.type}.`);
    }
    if (!prevNode && n.type && !ALLOWED_NEW_NODE_TYPES.has(n.type)) {
      throw new AgentError('E_UNSUPPORTED', `exec cannot synthesize unsupported node type "${n.type}".`);
    }
    assertArg(typeof n.name === 'string' && n.name.length <= 200, 'Object name exceeds 200 characters.');
    for (const p of ['position', 'quaternion', 'scale']) {
      assertArg(Array.isArray(n[p]) && n[p].length === (p === 'quaternion' ? 4 : 3) && n[p].every(Number.isFinite), `Invalid ${p}.`);
    }
  }
  return uuids;
}

function encodeMaterial(m) { return { type: m.type, name: m.name, ...Object.fromEntries(MAT_SCALARS.filter(k => k in m).map(k => [k, m[k]])), ...Object.fromEntries(MAT_COLORS.filter(k => m[k]?.isColor).map(k => [k, colorHex(m[k])])) }; }
function encodeGeometry(g) { const json = g.toJSON(); const out = json.data ? json : new THREE.BufferGeometry().copy(g).toJSON(); delete out.uuid; return out; }

async function executeIsolated(code, opts, ctx, tx, wrap, describe, isBusy, setBusy) {
  const logs = [];
  let worker, timer, ownsBusy = false, abortOff = null;
  const signal = ctx?.execCtx?.signal || opts.signal || null;
  const ownerToken = ctx?.execCtx?.ownerToken || null;
  const guard = ctx?.execCtx?.guard || null;
  const sceneEpoch = ctx?.execCtx?.sceneEpoch ?? ctx?.sceneManager?._sceneEpoch;
  const call = wrap('exec', async () => {
    ctx.assertActive?.();
    if (signal?.aborted || guard?.isRevoked?.()) throw new AgentError(signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED', 'exec cancelled before worker start.');
    assertArg(typeof code === 'string' && code.length <= 200000, 'exec code must be a string under 200KB.');
    const timeout = opts.timeout ?? 30000; assertArg(Number.isInteger(timeout) && timeout >= 1 && timeout <= 120000, 'timeout must be 1–120000ms.');
    const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
    const deadlineAt = nowMs() + timeout;
    const sameOwner = Boolean(ownerToken && tx.activeOwnerToken && ownerToken === tx.activeOwnerToken);
    if ((isBusy() || tx.open) && !sameOwner) throw new AgentError('E_TX_CONFLICT', 'exec requires no pending writes or transactions.', 'Commit or roll back your explicit transaction first.');
    setBusy(true); ownsBusy = true;
    const workerURL = new URL('./agent-exec-worker.js', import.meta.url);
    const policyResponse = await fetch(workerURL);
    if (signal?.aborted) throw new AgentError('E_CANCELLED', 'exec cancelled while initializing worker.');
    if (nowMs() >= deadlineAt) throw new AgentError('E_TIMEOUT', `exec exceeded ${timeout}ms.`);
    const policy = policyResponse.headers.get('content-security-policy') || '';
    if (!policy.includes("connect-src 'none'") || !policy.includes("worker-src 'none'")) throw new AgentError('E_PERMISSION', 'exec requires the server worker isolation policy.', 'Restart the updated server.py before using exec.');
    const sm = ctx.sceneManager;
    const liveNodes = ctx.scan();
    const nodes = liveNodes.map(o => {
      const entry = {
        uuid: o.uuid, agentId: ctx.ids.assign(o), type: o.type, name: o.name, visible: o.visible,
        parentUUID: liveNodes.includes(o.parent) ? o.parent.uuid : null,
        position: o.position.toArray(), quaternion: o.quaternion.toArray(), scale: o.scale.toArray(),
        geometry: o.geometry ? encodeGeometry(o.geometry) : null,
        materials: ctx.materialsOf(o).map(encodeMaterial),
      };
      if (o.isInstancedMesh) {
        entry.type = 'InstancedMesh';
        entry.instanceCount = o.count;
        entry.instanceMatrices = o.instanceMatrix?.array ? Array.from(o.instanceMatrix.array.subarray(0, o.count * 16)) : [];
      } else if (o.isLight) {
        if (o.color?.isColor) entry.lightColor = o.color.getHex();
        if (o.groundColor?.isColor) entry.groundColor = o.groundColor.getHex();
        if (typeof o.intensity === 'number') entry.lightIntensity = o.intensity;
        if (typeof o.distance === 'number') entry.lightDistance = o.distance;
        if (typeof o.decay === 'number') entry.lightDecay = o.decay;
      }
      return entry;
    });
    assertArg(JSON.stringify(nodes).length <= 24 * 1024 * 1024, 'exec scene snapshot exceeds 24MB.', 'Use direct agent APIs for large assets.');
    const before = new Map(nodes.map(n => [n.uuid, n]));
    const initial = tx.snap.capture({ deep: true });
    const response = await new Promise((resolve, reject) => {
      const remMs = Math.max(1, Math.round(deadlineAt - nowMs()));
      worker = new Worker(new URL('./agent-exec-worker.js', import.meta.url), { type: 'module' });
      const abortRun = () => {
        try { worker?.terminate(); } catch (_) {}
        reject(new AgentError(signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED', 'exec aborted; staged worker result discarded.', 'The live scene was not changed.'));
      };
      if (signal) {
        if (signal.aborted) { abortRun(); return; }
        signal.addEventListener('abort', abortRun, { once: true });
        abortOff = () => signal.removeEventListener('abort', abortRun);
      }
      timer = setTimeout(() => { worker.terminate(); reject(new AgentError('E_TIMEOUT', `exec exceeded ${timeout}ms.`, 'The worker was terminated; the live scene was not changed.')); }, remMs);
      worker.onerror = e => reject(new AgentError('E_INVALID_ARG', e.message));
      worker.onmessage = e => {
        const message = e.data;
        if (message.kind === 'log') { if (logs.length < 1000) logs.push(message.entry); }
        else if (message.kind === 'error') reject(new AgentError(message.error.code, message.error.message, message.error.hint));
        else if (message.kind === 'result') resolve(message);
      };
      worker.postMessage({ code, nodes, selection: sm.getSelectedObjects().map(o => ctx.ids.assign(o)) });
    });
    worker.terminate(); clearTimeout(timer);
    if (signal?.aborted) throw new AgentError('E_CANCELLED', 'exec cancelled before committing staged changes.');
    const intervening = tx.snap.diff(initial);
    if (!intervening.empty || intervening.selectionChanged) throw new AgentError('E_TX_CONFLICT', 'The user changed the scene during exec.', 'Retry against the current scene; user edits were preserved.');
    assertArg(Array.isArray(response.nodes) && response.nodes.length <= 5000, 'exec scene exceeds object limit.');
    const uuids = validateExecNodes(response.nodes, before);
    if (nowMs() >= deadlineAt || signal?.aborted) throw new AgentError('E_TIMEOUT', `exec exceeded ${timeout}ms before commit.`);
    for (const n of response.nodes) {
      if (!n.parentUUID) continue;
      assertArg(uuids.has(n.parentUUID), 'Missing parent UUID.');
      const visited = new Set([n.uuid]); let parent = n.parentUUID;
      while (parent) { assertArg(!visited.has(parent), 'Scene hierarchy contains a cycle.'); visited.add(parent); parent = response.nodes.find(x => x.uuid === parent)?.parentUUID; }
    }
    const removed = nodes.filter(n => !uuids.has(n.uuid));
    if (opts.dryRun) {
      const changes = { added: [], removed: removed.map(n => ({ agentId: n.agentId, name: n.name, type: n.type })), modified: [], materialsChanged: [], texturesChanged: 0, geometriesChanged: 0 };
      for (const n of response.nodes) {
        const old = before.get(n.uuid);
        if (!old) { changes.added.push({ agentId: null, name: n.name, type: n.type }); continue; }
        const fields = ['position', 'quaternion', 'scale', 'name', 'visible', 'parentUUID'].filter(k => JSON.stringify(n[k]) !== JSON.stringify(old[k]));
        if (JSON.stringify(n.geometry) !== JSON.stringify(old.geometry)) { fields.push('geometry'); changes.geometriesChanged++; }
        if (JSON.stringify(n.materials) !== JSON.stringify(old.materials)) { fields.push('material'); changes.materialsChanged.push({ agentId: n.agentId }); }
        if (fields.length) changes.modified.push({ agentId: n.agentId, name: n.name, fields });
      }
      return { value: toPlain(response.value, describe), logs, changes, txId: null, dryRun: true, autoCommit: false };
    }
    if (removed.length) await ctx.requireConfirm('exec deletes scene objects', removed.map(n => n.name).join(', '), opts);
    ctx.assertActive?.();
    if (signal?.aborted || guard?.isRevoked?.()) throw new AgentError(signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED', 'exec cancelled after confirmation.');
    const confirmedDiff = tx.snap.diff(initial);
    if (!confirmedDiff.empty || confirmedDiff.selectionChanged) throw new AgentError('E_TX_CONFLICT', 'Scene changed while waiting for confirmation.', 'Retry against the current scene.');
    const transaction = tx.begin(opts.label || 'Execute script', { deep: true, txMode: 'staged', signal, ownerToken, guard, sceneEpoch, sessionToken: ctx.execCtx?.sessionToken, explicit: opts.autoCommit === false });
    try {
      const objects = new Map(liveNodes.map(o => [o.uuid, o]));
      for (const n of response.nodes) {
        let object = objects.get(n.uuid);
        if (!object) {
          if (n.type === 'InstancedMesh' && n.geometry) {
            const g = new THREE.BufferGeometryLoader().parse(n.geometry);
            const cnt = Math.max(0, Number(n.instanceCount) || 0);
            const inst = new THREE.InstancedMesh(g, new THREE.MeshStandardMaterial(), cnt);
            if (Array.isArray(n.instanceMatrices) && n.instanceMatrices.length >= cnt * 16 && inst.instanceMatrix?.array) {
              inst.instanceMatrix.array.set(n.instanceMatrices.slice(0, cnt * 16));
              inst.instanceMatrix.needsUpdate = true;
            }
            object = inst;
          } else if (n.geometry) object = new THREE.Mesh(new THREE.BufferGeometryLoader().parse(n.geometry), new THREE.MeshStandardMaterial());
          else if (n.type === 'PointLight') object = new THREE.PointLight(n.lightColor ?? 0xffffff, n.lightIntensity ?? 1, n.lightDistance ?? 0, n.lightDecay ?? 2);
          else if (n.type === 'DirectionalLight') object = new THREE.DirectionalLight(n.lightColor ?? 0xffffff, n.lightIntensity ?? 1);
          else if (n.type === 'SpotLight') object = new THREE.SpotLight(n.lightColor ?? 0xffffff, n.lightIntensity ?? 1, n.lightDistance ?? 0);
          else if (n.type === 'HemisphereLight') object = new THREE.HemisphereLight(n.lightColor ?? 0xffffff, n.groundColor ?? 0x444444, n.lightIntensity ?? 1);
          else if (n.type === 'AmbientLight') object = new THREE.AmbientLight(n.lightColor ?? 0xffffff, n.lightIntensity ?? 1);
          else object = n.type === 'Bone' ? new THREE.Bone() : new THREE.Group();
          object.uuid = n.uuid; object.name = n.name; ctx.ids.assign(object); objects.set(n.uuid, object);
        }
      }
      removed.filter(n => !removed.some(p => p.uuid === n.parentUUID)).forEach(n => ctx.detach(objects.get(n.uuid)));
      for (const n of response.nodes) {
        const object = objects.get(n.uuid), old = before.get(n.uuid);
        const parent = n.parentUUID ? objects.get(n.parentUUID) : sm.rootContainer;
        if (!old) sm.addObject(object, parent, false, false);
        else if ((old.parentUUID || null) !== n.parentUUID) parent.add(object);
        object.position.fromArray(n.position); object.quaternion.fromArray(n.quaternion); object.scale.fromArray(n.scale); object.visible = n.visible;
        if (!old || n.name !== old.name) sm.renameObject(object, n.name);
        if (!object.isLight && !object.isCamera && n.geometry && (!old || JSON.stringify(n.geometry) !== JSON.stringify(old.geometry))) object.geometry = new THREE.BufferGeometryLoader().parse(n.geometry);
        if (!object.isLight && !object.isCamera && n.materials.length && (!old || JSON.stringify(n.materials) !== JSON.stringify(old.materials))) {
          const materials = n.materials.map((data, i) => {
            const source = ctx.materialsOf(object)[i];
            const mat = source?.clone() || new THREE.MeshPhysicalMaterial();
            const { type, ...params } = data; mat.setValues(params); mat.needsUpdate = true; ctx.materials.assign(mat); return mat;
          });
          ctx.setMaterials(object, materials);
        }
        ctx.assignHierarchy(object); object.updateMatrix();
      }
      if (response.selection) sm.setSelection(response.selection.map(id => ctx.scan().find(o => o.userData.agentId === id)).filter(Boolean));
      const jobResults = new Map();
      const resolveExecTarget = (ref) => {
        if (!ref) return ref;
        if (typeof ref === 'string' && objects.has(ref)) return objects.get(ref);
        return ref;
      };
      if (Array.isArray(response.commands) && response.commands.length && typeof window !== 'undefined' && window.studio) {
        for (const cmd of response.commands) {
          ctx.assertActive?.();
          if (nowMs() >= deadlineAt) throw new AgentError('E_TIMEOUT', `exec exceeded ${timeout}ms during host commands.`);
          if (!cmd || !Array.isArray(cmd.args)) continue;
          let cmdRes = null;
          if (cmd.method === 'applyProceduralPBR' && typeof window.studio.applyProceduralPBR === 'function') {
            cmdRes = await window.studio.applyProceduralPBR(resolveExecTarget(cmd.args[0]), cmd.args[1]);
          } else if (cmd.method === 'setColor' && typeof window.studio.setColor === 'function') {
            window.studio.setColor(resolveExecTarget(cmd.args[0]), cmd.args[1]);
            cmdRes = { ok: true };
          } else if (cmd.method === 'setEmissive' && typeof window.studio.setEmissive === 'function') {
            window.studio.setEmissive(resolveExecTarget(cmd.args[0]), cmd.args[1], cmd.args[2]);
            cmdRes = { ok: true };
          } else if (cmd.method === 'boolean' && typeof window.studio.boolean === 'function') {
            cmdRes = await window.studio.boolean(cmd.args[0], resolveExecTarget(cmd.args[1]), resolveExecTarget(cmd.args[2]), cmd.args[3]);
          } else if (cmd.method === 'exportModel') {
            const deadlineAtMs = Math.min(ctx.execCtx?.deadlineAtMs ?? Infinity, Date.now() + (deadlineAt - nowMs()));
            const exp = await agentExport(window.app?.exporter, { ...(cmd.args[0] || {}), signal, deadlineAtMs });
            ctx.assertActive?.();
            if (nowMs() >= deadlineAt) throw new AgentError('E_TIMEOUT', 'Export exceeded exec deadline.');
            cmdRes = { ok: true, filename: exp?.filename || 'model.glb', bytes: exp?.blob?.size || exp?.buffer?.byteLength || 0 };
          }
          if (cmd.jobId && cmdRes !== null) jobResults.set(cmd.jobId, cmdRes);
        }
      }
      if (jobResults.size) {
        const rewriteExecTokens = (val) => {
          if (Array.isArray(val)) return val.map(rewriteExecTokens);
          if (!val || typeof val !== 'object') return val;
          if (val.__execJobToken && jobResults.has(val.__execJobToken)) {
            return jobResults.get(val.__execJobToken);
          }
          const out = {};
          for (const [k, v] of Object.entries(val)) out[k] = rewriteExecTokens(v);
          return out;
        };
        response.value = rewriteExecTokens(response.value);
      }
      ctx.assertActive?.();
      ctx.changed();
      const changes = tx.preview(transaction);
      if (opts.dryRun) tx.rollback(transaction.txId);
      else if (opts.autoCommit !== false) tx.commit(transaction.txId);
      return { value: toPlain(response.value, describe), logs, changes, txId: transaction.txId, dryRun: !!opts.dryRun, autoCommit: opts.autoCommit !== false };
    } catch (e) { if (transaction.status === 'open') tx.rollback(transaction.txId); throw e; }
  }, { register: false });
  try {
    const result = await call();
    return result.ok ? { ...result, value: result.data.value, logs } : { ...result, value: null, logs };
  } finally { abortOff?.(); clearTimeout(timer); worker?.terminate(); if (ownsBusy) setBusy(false); }
}

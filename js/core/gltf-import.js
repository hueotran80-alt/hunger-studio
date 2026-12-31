/**
 * Stage a glTF independently of the live scene. Only the detached decode is
 * raced with cancellation. Its last owner must release even a late result.
 */
import { createExecutionContext } from './execution-lifecycle.js';
import { firstPlayableClip } from '../animation/clip-selection.js';
import { createMutationGuard } from './mutation-guard.js';
import { computeCommandBytes } from './history-bus.js';
import { visitObjectHistoryResources } from './history-resource-budget.js';

function cancelled(message) {
  return Object.assign(new Error(message), { code: 'E_CANCELLED', name: 'AbortError' });
}

function txConflict(message) {
  return Object.assign(new Error(message), { code: 'E_TX_CONFLICT' });
}

function watchReplacement(sm, engine, timeline) {
  const revision = sm.revision;
  const frame = timeline?.currentFrame;
  const playing = timeline?.isPlaying;
  const selection = sm.getSelectedObjects();
  const active = sm.activeObject;
  const selectionChanged = () => {
    const current = sm.getSelectedObjects();
    return sm.activeObject !== active || current.length !== selection.length ||
      current.some((object, i) => object !== selection[i]);
  };
  const off = [];
  let edited = false;
  const mark = () => { edited = true; };
  const sceneEvents = ['previewChanged', 'lockChanged', 'materialChanged', 'transformChanged'];
  const timelineEvents = ['tracksChanged', 'nlaChanged', 'driversChanged', 'actionsChanged',
    'frameRangeChanged', 'fpsChanged', 'loopToggled'];
  for (const [owner, events, handler = mark] of [
    [sm, sceneEvents], [timeline, timelineEvents],
    [sm, ['selectionChanged'], () => { if (selectionChanged()) mark(); }],
    [timeline, ['playStateChanged'], event => { if (!event?.automatic) mark(); }],
  ]) {
    if (!owner?.on || !owner?.off) continue;
    for (const event of events) {
      owner.on(event, handler);
      off.push(() => owner.off(event, handler));
    }
  }
  const view = globalThis.window?.sceneManager === sm ? globalThis.window : null;
  const domEvents = [
    [engine?.transformControls, 'objectChange', mark],
    [engine?.controls, 'start', mark], // Intentional navigation, not damping/animation ticks.
    [view, 'blender:objectTransformed', mark],
    [view, 'blender:geometryChanged', mark],
  ];
  for (const [owner, event, handler] of domEvents) {
    if (!owner?.addEventListener || !owner?.removeEventListener) continue;
    owner.addEventListener(event, handler);
    off.push(() => owner.removeEventListener(event, handler));
  }
  const dispose = () => { for (const stop of off.splice(0)) stop(); };
  return {
    dispose,
    assertFresh() {
      dispose(); // Placement's own events are not competing edits.
      const pausedSeek = !playing && !timeline?.isPlaying && frame !== timeline?.currentFrame;
      if (edited || pausedSeek || selectionChanged() || sm.revision !== revision || engine?.transformControls?.dragging ||
          engine?.isTransforming || view?.modalTransformManager?.isActive) {
        throw txConflict('The scene was edited while loading the replacement. Retry against the current scene.');
      }
    },
  };
}

export async function stageGLTF(getManager, options, prepare, commit, { replace = false, engine, timeline } = {}) {
  const sm = getManager();
  const epoch = sm?._sceneEpoch ?? 1;
  const scene = sm?.scene;
  const container = sm?.rootContainer;
  const timeoutMs = Number(options.timeoutMs);
  // Legacy callers without a deadline may load large files for >20s.
  const ctx = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? createExecutionContext({ signal: options.signal, timeoutMs, txMode: 'staged' })
    : null;
  const signal = ctx?.signal ?? options.signal;
  // The scene can invalidate independently of the caller. Never retain a
  // listener on an external signal while waiting for an unabortable decoder.
  const preparation = new AbortController();
  const guard = createMutationGuard({ signal, txMode: 'staged', label: 'importGLTF' });
  const sameScene = () => getManager() === sm && sm?.scene === scene &&
    sm?.rootContainer === container && (sm?._sceneEpoch ?? 1) === epoch;
  const abortError = () => signal?.reason?.code === 'E_TIMEOUT'
    ? signal.reason : cancelled('GLTF import aborted');
  const assertActive = () => {
    if (ctx?.remainingMs() === 0 && !signal.aborted) ctx.cancel('timeout');
    if (signal?.aborted) throw abortError();
    if (!sameScene()) throw cancelled('Scene changed during GLTF import');
    guard.assertActive();
  };
  let finished = false;
  let pending;
  let intent;
  let rejectLoad;
  const interrupt = error => {
    preparation.abort(error);
    rejectLoad(error);
  };
  const onAbort = () => interrupt(abortError());
  const onSceneChange = () => {
    guard.revoke('Scene changed during GLTF import');
    interrupt(cancelled('Scene changed during GLTF import'));
  };
  const release = data => {
    if (data?.root && !data.root.parent && !sm?._isObjectReferencedInHistory?.(data.root)) {
      sm?.deepDisposeObject?.(data.root);
    }
  };
  try {
    assertActive();
    if (replace && sm?.recordExecutedCommand) intent = watchReplacement(sm, engine, timeline);
    const interrupted = new Promise((_, reject) => { rejectLoad = reject; });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (sm?.off) sm.on('sceneInvalidated', onSceneChange);
    const decoded = prepare({ signal: preparation.signal, assertActive, deadlineAtMs: ctx?.deadlineAtMs }).then(data => {
      if (finished) release(data);
      else pending = data;
      return data;
    });
    const data = await Promise.race([decoded, interrupted]);
    assertActive();
    const result = commit(data, { assertActive, sameScene, assertFresh: intent?.assertFresh });
    pending = null;
    return result;
  } finally {
    finished = true;
    intent?.dispose();
    signal?.removeEventListener('abort', onAbort);
    sm?.off?.('sceneInvalidated', onSceneChange);
    guard.dispose();
    ctx?.dispose();
    release(pending);
  }
}

// Only the two sides of this particular edit belong to history. Keep the
// original Object3Ds (including material/geometry identity) rather than cloning
// a scene. Capture at commit, never while waiting for network or decode.
function captureTree(sm, timeline, root) {
  const nodes = [];
  const tracks = timeline?.captureTracks?.(root) || [];
  root.traverse(node => {
    const id = node.userData?.id;
    const collections = [];
    for (const col of sm.collectionManager.collections.values()) {
      if (col.objectUuids.has(node.uuid)) collections.push(col.id);
    }
    // detachClip resets animated channels to their original bind pose.
    const pose = tracks.length ? {
      position: node.position.clone(), quaternion: node.quaternion.clone(),
      scale: node.scale.clone(), morph: node.morphTargetInfluences?.slice(),
    } : null;
    const action = timeline?.clips?.get(node.uuid)?.action;
    const playback = action ? {
      enabled: action.enabled, paused: action.paused, time: action.time, weight: action.weight,
      timeScale: action.timeScale, loop: action.loop, repetitions: action.repetitions,
      clampWhenFinished: action.clampWhenFinished,
    } : null;
    nodes.push({ node, id: sm.objects.get(id) === node ? id : null, collections, pose, playback });
  });
  return { root, name: root.name, parent: root.parent, index: root.parent.children.indexOf(root), tracks, nodes };
}

function capture({ sm, studio, engine, timeline, keepScene }, roots) {
  const camera = engine?.camera;
  const gizmo = engine?.transformControls;
  return {
    trees: roots.map(root => captureTree(sm, timeline, root)).sort((a, b) => a.index - b.index),
    selection: sm.getSelectedObjects(), active: sm.activeObject,
    camera: !keepScene && camera ? {
      position: camera.position.clone(), quaternion: camera.quaternion.clone(),
      target: engine.controls?.target?.clone(), transformObject: gizmo?.object, visible: gizmo?.visible,
    } : null,
    frame: timeline && (!keepScene || !studio) ? [timeline.startFrame, timeline.endFrame, timeline.currentFrame] : null,
    created: !keepScene ? [...studio._createdObjects] : null,
    callbacks: !keepScene ? studio._animationCallbacks.slice() : null,
    helper: studio?._currentSkeletonHelper, mixer: studio?._characterMixer,
    mixerRoot: studio?._characterMixerRoot, action: studio?._currentAction,
  };
}

function detach({ sm, studio, timeline, keepScene }, roots, check) {
  for (const root of roots) {
    if (!root.parent && sm.objects.get(root.userData.id) !== root) continue;
    check();
    if (!sm.removeObject(root, false, false)) throw new Error('Cannot detach ' + root.name);
    check();
    // removeObject unregisters the root, not individually tracked descendants.
    root.traverse(node => {
      if (sm.objects.get(node.userData.id) === node) sm.objects.delete(node.userData.id);
    });
    if (timeline !== sm._timelineEngine()) timeline?.clearTracksUnder?.(root);
  }
  if (keepScene && studio) {
    // Additive loads displace the preview slots, NOT the previous actor.
    // Its helper/mixer are retained by the command until undo or eviction.
    studio._currentSkeletonHelper?.removeFromParent();
    studio._currentSkeletonHelper = null;
    studio._currentAction = studio._characterMixer = studio._characterMixerRoot = null;
    studio._syncCharacterTicker();
  }
}

function restoreTree({ sm, timeline }, tree, check) {
  const { root, name, parent, index, tracks, nodes } = tree;
  if (root.parent !== parent) {
    sm.addObject(root, parent, false, false);
    check();
  }
  root.name = name;
  const siblings = parent.children;
  siblings.splice(siblings.indexOf(root), 1);
  siblings.splice(index, 0, root);
  for (const { node, id, collections } of nodes) {
    if (id != null) sm.objects.set(id, node);
    for (const col of sm.collectionManager.collections.values()) {
      if (collections.includes(col.id)) col.objectUuids.add(node.uuid);
      else col.objectUuids.delete(node.uuid);
    }
  }
  if (tracks.length) timeline.restoreCapturedTracks(tracks, root, { evaluate: false });
  check();
  for (const { node, pose, playback } of nodes) {
    if (pose) {
      node.position.copy(pose.position);
      node.quaternion.copy(pose.quaternion);
      node.scale.copy(pose.scale);
      // PropertyBinding retains this exact array when the mixer is restored.
      if (pose.morph) {
        const weights = node.morphTargetInfluences ??= [];
        for (let i = 0; i < pose.morph.length; i++) weights[i] = pose.morph[i];
      }
      node.updateMatrix();
    }
    if (playback) {
      const action = timeline.clips.get(node.uuid)?.action;
      if (!action) throw new Error('Could not restore clip for ' + node.name);
      Object.assign(action, playback);
    }
  }
}

function restore(ctx, state, check) {
  const { sm, studio, timeline, engine } = ctx;
  for (const tree of state.trees) {
    check();
    restoreTree(ctx, tree, check);
  }
  if (state.frame) {
    const [start, end, frame] = state.frame;
    if (start !== timeline.startFrame || end !== timeline.endFrame) timeline.setFrameRange(start, end, false);
    check();
    timeline.currentFrame = frame;
  }
  if (state.created) {
    studio._createdObjects.clear();
    for (const object of state.created) studio._createdObjects.add(object);
    studio.stopAnimations();
    if (state.callbacks.length) {
      const [first] = state.callbacks;
      studio.animate(first.mesh, first.callback); // Restart one shared ticker.
      studio._animationCallbacks = state.callbacks.slice();
    }
  }
  if (studio) {
    studio._characterMixer = state.mixer;
    studio._characterMixerRoot = state.mixerRoot;
    studio._currentAction = state.action;
    studio._currentSkeletonHelper = state.helper;
    if (state.helper && !state.helper.parent) sm.scene.add(state.helper);
    studio._syncCharacterTicker();
  }
  check();
  sm.setSelection(state.selection.filter(node => sm._isAttachedToScene(node)), state.active);
  check();
  if (state.camera) {
    const { camera, controls, transformControls } = engine;
    const saved = state.camera;
    camera.position.copy(saved.position);
    if (saved.target) {
      controls.target.copy(saved.target);
      controls.update();
      check();
    }
    camera.quaternion.copy(saved.quaternion);
    if (transformControls) {
      if (sm._isAttachedToScene(saved.transformObject)) transformControls.attach?.(saved.transformObject);
      else transformControls.detach();
      check();
      transformControls.visible = saved.visible;
    }
  }
}

function assertOwner(sm) {
  if (sm._isCapturingCommands?.() || sm._batchStack?.length || sm._syncReadOnlyTool) {
    throw txConflict('Cannot import into an active editor transaction');
  }
}

// Use the normal history bus, not a second enclosing TxManager snapshot. One
// synchronous publication point after all fallible placement work succeeds.
export function commitGLTF(ctx, { assertActive, sameScene, assertFresh }) {
  const { sm, studio, timeline, model, keepScene, startCharacter } = ctx;
  assertOwner(sm);
  const previous = keepScene ? [] : sm._filterTopLevelRoots(
    [...sm.objects.values()].filter(node => !node.userData.isSystemObject && sm._isAttachedToScene(node)),
  );
  const before = capture(ctx, previous);
  let after;
  let applied = false;
  const command = {
    description: !studio ? 'Add ' + model.name : keepScene ? 'Import character' : 'Replace scene with character',
    object: model,
    objects: [...previous, model, ...(before.helper ? [before.helper] : [])],
    visitRetainedResources(visit) { visitObjectHistoryResources(sm, command, visit, [before, after]); },
    dataSize() { return computeCommandBytes(command); },
    undo() { swap(after, before, false); },
    execute() { swap(before, after, true); },
    dispose() {
      // In replace mode or after undo, native detached-rig ownership handles
      // the mixer. Only a displaced additive preview has no detached model.
      if (!studio || !keepScene || !applied) return;
      // stopAllAction restores the original bind pose. Never do that to a
      // parked, un-ticked mixer whose root is still live or owned by history.
      if (before.mixer && before.mixer !== studio._characterMixer &&
          !sm._isAttachedToScene(before.mixerRoot) && !sm._isObjectReferencedInHistory(before.mixerRoot)) {
        before.mixer.stopAllAction();
        before.mixer.uncacheRoot(before.mixerRoot);
      }
    },
  };

  function swap(from, to, forward, initial = false) {
    // Only this synchronous section owns the graph. Listeners must not capture
    // a snapshot of a partially detached or not-yet-published model.
    assertOwner(sm);
    if (sm._placingGLTF) throw cancelled('Another GLTF edit is in progress');
    sm._placingGLTF = { command, epoch: sm._sceneEpoch ?? 1 };
    try {
      apply(from, to, forward, initial);
    } finally {
      delete sm._placingGLTF;
    }
  }

  function apply(from, to, forward, initial) {
    const epoch = sm._sceneEpoch ?? 1;
    const stable = () => (sm._sceneEpoch ?? 1) === epoch && (!initial || sameScene());
    const checkScene = () => {
      if (!stable()) throw cancelled('Scene changed while placing character');
    };
    const check = initial ? assertActive : checkScene;
    const revision = sm.revision;
    const incoming = forward ? [model] : previous;
    check();
    if (initial && !keepScene) assertFresh?.();
    try {
      detach(ctx, forward ? previous : [model], check);
      check();
      if (initial) {
        if (studio && !sm._getRapidStudio()) sm.studio = studio;
        if (sm.objects.has(model.userData.id)) delete model.userData.id;
        // objectAdded can synchronously open a replacement scene. Only select
        // after the event has returned and the placement still owns the scene.
        sm.addObject(model, null, false, false);
        check();
        if (model.animations?.length && timeline) {
          const first = firstPlayableClip(model);
          if (first) timeline.attachClip?.(model, first, { evaluate: 'clip', syncRange: !keepScene || !studio });
          check();
          timeline.emit?.('animationsImported', { object: model, animations: model.animations });
          check();
        }
        if ((!keepScene || !studio) && model.userData.selectable) {
          sm.select(model);
          check();
        }
        startCharacter?.(check);
        check();
        after = capture(ctx, [model]);
        if (after.helper && !command.objects.includes(after.helper)) command.objects.push(after.helper);
        check();
        assertOwner(sm);
        applied = forward; // An immediately evicted command already owns the parked preview.
        try {
          sm.recordExecutedCommand(command);
        } catch (error) {
          // A post-publication observer cannot un-evict the redo branch.
          // Only failures *before* publication permit rolling back the graph.
          if (!sm.undoStack.includes(command) && !sm.redoStack.includes(command)) throw error;
          console.warn('[GLTF] History observer failed after publication:', error);
        }
        checkScene();
      } else {
        restore(ctx, to, check);
        checkScene();
      }
      applied = forward;
      if (!keepScene) {
        sm._invalidateScene();
        // Only this edit's own epoch increment is expected. A sceneInvalidated
        // listener may itself clear/replace the scene before undo/redo returns.
        if (sm._sceneEpoch !== epoch + 1) throw cancelled('Scene changed during replacement');
      }
    } catch (reason) {
      // An add/remove may have thrown *after* updating the graph. Recover
      // from actual membership, not just the list of calls which returned.
      if (stable()) {
        try {
          detach(ctx, incoming, checkScene);
          restore(ctx, from, checkScene);
          sm.revision = revision;
        } catch (rollback) {
          throw new AggregateError([reason, rollback], 'GLTF placement and rollback both failed', { cause: reason });
        }
      } else {
        // An external clear during objectAdded cannot see the old roots
        // detached by this swap. Release only orphans, via normal live/history
        // ownership checks; never roll the stale scene back over the new one.
        const objects = command.objects.filter(root => !root.parent);
        if (objects.length) sm._disposeEvictedCommands([{ objects }]);
      }
      throw reason;
    }
  }

  swap(before, null, true, true);
  return model;
}

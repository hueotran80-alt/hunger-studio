/**
 * Track 4.3.1D Probes — Vision Refine (Auto + Interactive) & Post-Animation Cancellation Guards.
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createBarrier, createDomlessCopilot } from './fixtures_track430_sse.mjs';
import { defineTrack430Probe, withBoundedTimeout, settleAndAssertClean } from './track430_harness.mjs';
import {
  withMockWorkerAndCsp,
  makeScenePayloadWithAddedBox,
  createRealSceneHostWithAgent,
} from './probes_track431d_runtime.mjs';

export function createTrack431dVisionProbes(deps = {}) {
  const CopilotClass = deps.AICopilot || undefined;
  const recordMode = deps.recordMode || (() => {});

  return [
    defineTrack430Probe({
      id: 'CONC-D-07a',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'vision_refine',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const copilot = createDomlessCopilot({ CopilotClass, autoRunCode: true });
        copilot.settings.humanConstructionMode = true;
        copilot.settings.visualCritique = true;
        copilot._captureDiagnosticSnapshot = () => ({
          scorecard: { incomplete: false, sceneSummary: { meshCount: 1, renderedTris: 12 } },
          dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwC1RRRXxJ+lH//Z',
          metrics: { width: 1, height: 1, depth: 1, minY: 0, meshCount: 1, renderedTris: 12, drawCalls: 1, uniqueMaterials: 1, uniqueImages: 0 },
        });
        const refineEntered = createBarrier();
        const refineRelease = createBarrier();
        const committed = { description: 'Vision Refine fixture' };
        let execCalls = 0;
        let seenHumanModeDuringExec = null;
        copilot._callWithFailover = async () => {
          refineEntered.resolve();
          await withBoundedTimeout(refineRelease.promise, 1500);
          return { explanation: 'Upgraded', code: 'studio.addCube();' };
        };
        copilot.executeGeneratedCode = async (_code, opts) => {
          execCalls += 1;
          seenHumanModeDuringExec = copilot.settings.humanConstructionMode;
          assert.equal(opts.skipHumanAnimation, true);
          assert.equal(opts.selfCorrectionMode, true);
          assert.equal(typeof opts.validateCandidate, 'function');
          // The positive control models a commit. A bare true is a no-op in 4.10C.
          opts.onExecutionResult({ transaction: committed, checkUndoDrift: () => ({ drifted: false }) });
          return true;
        };

        // 1) Automatic Vision Refine: Stop during _callWithFailover -> 0 executeGeneratedCode & settings untouched
        assert.ok(copilot._turnController, 'AICopilot must expose _turnController');
        const turnA = copilot._turnController.beginTurn();
        const planA = { provider: 'openai', model: 'gpt-4o-mini', authMode: 'managed', turn: turnA, signal: turnA.signal };
        const pRefine = copilot.refineCurrentSceneWithVision({
          originalPrompt: 'Build house',
          previousCode: 'studio.addCube();',
          turnPlan: planA,
          turn: turnA,
        });
        await withBoundedTimeout(refineEntered.promise, 1000);
        copilot.stopGeneration();
        copilot.settings.humanConstructionMode = true;
        refineRelease.resolve();
        const resRefine = await withBoundedTimeout(pRefine, 1000);
        assert.equal(resRefine?.ok, false, 'Stopped Vision Refine must not succeed');
        assert.equal(execCalls, 0, 'Stopped Vision Refine must NEVER call executeGeneratedCode');
        assert.equal(copilot.settings.humanConstructionMode, true, 'Vision Refine must never mutate shared humanConstructionMode');

        // 2) Active Vision Refine control: passes skipHumanAnimation without mutating shared humanConstructionMode
        const turnActive = copilot._turnController.beginTurn();
        const planActive = { provider: 'openai', model: 'gpt-4o-mini', authMode: 'managed', turn: turnActive, signal: turnActive.signal };
        copilot._callWithFailover = async () => ({ explanation: 'Upgraded2', code: 'studio.addCube();' });
        const okRefine = await copilot.refineCurrentSceneWithVision({
          originalPrompt: 'Build house',
          previousCode: 'studio.addCube();',
          turnPlan: planActive,
          turn: turnActive,
        });
        assert.equal(okRefine?.ok, true);
        assert.equal(copilot._lastDslSelfCorrection?.command, committed);
        assert.equal(execCalls, 1);
        assert.equal(seenHumanModeDuringExec, true, 'refineCurrentSceneWithVision must pass skipHumanAnimation instead of mutating this.settings.humanConstructionMode');
        copilot._turnController.finishTurn(turnActive);

        // 3) Interactive Vision Refine: Stop during refine -> start Turn B -> late finally must NOT reset B
        const interEntered = createBarrier();
        const interRelease = createBarrier();
        copilot._callWithFailover = async () => {
          interEntered.resolve();
          await withBoundedTimeout(interRelease.promise, 1500);
          return { explanation: 'LateInteractive', code: 'studio.addCube();' };
        };
        const pInter = copilot._runInteractiveVisionRefine('Build house', 'studio.addCube();');
        await withBoundedTimeout(interEntered.promise, 1000);
        copilot.stopGeneration();
        const turnB = copilot._turnController.beginTurn();
        copilot.isGenerating = true;
        interRelease.resolve();
        await settleAndAssertClean([pInter], { timeoutMs: 1000 });
        assert.equal(copilot.isGenerating, true, 'Late _runInteractiveVisionRefine finally must NOT reset B isGenerating');
        assert.equal(execCalls, 1, 'Late interactive refine must NOT call executeGeneratedCode');
        copilot._turnController.finishTurn(turnB);
        copilot.isGenerating = false;
        recordMode('CONC-D-07a', 'raw', { evidence: true });
      },
    }),

    defineTrack430Probe({
      id: 'CONC-D-07b',
      phase: '4.3.1D',
      suite: 'track431d',
      category: 'vision_refine',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const host = await createRealSceneHostWithAgent({ withCube: false });
        const copilot = createDomlessCopilot({ CopilotClass, autoRunCode: true });
        copilot.settings.humanConstructionMode = true;
        copilot.settings.constructionSpeed = 200;
        let sceneUpdatedEvents = 0;
        let outlinerRenders = 0;
        let inspectorUpdates = 0;
        const rafEntered = createBarrier();
        const rafQueue = [];
        const origWin = globalThis.window;
        const origDoc = globalThis.document;
        const origRaf = globalThis.requestAnimationFrame;

        const makeEl = (id = '') => {
          const classes = new Set();
          const children = [];
          return {
            id,
            className: '',
            innerHTML: '',
            textContent: '',
            onclick: null,
            classList: {
              add: (...names) => names.forEach((n) => classes.add(n)),
              remove: (...names) => names.forEach((n) => classes.delete(n)),
              contains: (n) => classes.has(n),
            },
            appendChild(child) { children.push(child); return child; },
            querySelector(sel) {
              if (!this._subs) this._subs = new Map();
              if (!this._subs.has(sel)) this._subs.set(sel, makeEl(sel));
              return this._subs.get(sel);
            },
          };
        };
        let hudEl = null;
        const bodyEl = makeEl('body');
        globalThis.document = {
          body: bodyEl,
          getElementById: (id) => (id === 'blender-construction-hud' ? hudEl : null),
          querySelector: () => null,
          createElement: () => {
            const el = makeEl();
            const origSet = Object.getOwnPropertyDescriptor(el, 'id');
            Object.defineProperty(el, 'id', {
              get: () => el._id || '',
              set: (v) => { el._id = v; if (v === 'blender-construction-hud') hudEl = el; },
              configurable: true,
              enumerable: true,
            });
            void origSet;
            return el;
          },
        };
        globalThis.requestAnimationFrame = (cb) => {
          rafQueue.push(cb);
          rafEntered.resolve();
          return rafQueue.length;
        };
        globalThis.window = {
          THREE,
          scene: host.scene,
          studio: host.studio,
          sceneManager: host.sm,
          engine: host.engine,
          camera: host.engine.camera,
          dispatchEvent: (ev) => {
            if (ev?.type === 'blender:scene-updated') sceneUpdatedEvents += 1;
          },
          outliner: { render: () => { outlinerRenders += 1; } },
          inspector: { updateObjectProperties: () => { inspectorUpdates += 1; } },
        };

        try {
          await withMockWorkerAndCsp({
            onWorkerExecute: (w, msg) => {
              const payload = makeScenePayloadWithAddedBox(msg.scene, 'AnimBox');
              w.onmessage?.({
                data: { kind: 'result', payload, selection: msg.selection, assets: [], commands: [], value: null, hasAnimations: true },
              });
            },
          }, async () => {
            assert.ok(copilot._turnController, 'AICopilot must expose _turnController');
            const turnA = copilot._turnController.beginTurn();
            copilot.conversationContext.createdObjects = ['BEFORE_ANIM'];
            const pExec = copilot.executeGeneratedCode('studio.addCube();', { turn: turnA });
            await withBoundedTimeout(rafEntered.promise, 1000, 'Real _playHumanConstructionSequence RAF never entered');

            const animMesh = host.scene.getObjectByName('AnimBox');
            assert.ok(animMesh, 'AnimBox must exist in real SceneManager');
            assert.ok(hudEl, 'Construction HUD must be created by real _playHumanConstructionSequence');
            assert.equal(hudEl.classList.contains('hud-hidden'), false, 'HUD must be visible while A animates');

            const eventsBeforeStop = sceneUpdatedEvents;
            const outlinerBeforeStop = outlinerRenders;
            const inspectorBeforeStop = inspectorUpdates;

            // Stop A while its controlled RAF callback is still pending
            copilot.stopGeneration();

            // Immediately upon Stop (BEFORE B runs or snapshots), A must have restored mesh from temporary scale & hidden HUD
            assert.deepEqual(
              [Math.round(animMesh.scale.x * 1000) / 1000, Math.round(animMesh.scale.y * 1000) / 1000, Math.round(animMesh.scale.z * 1000) / 1000],
              [1, 1, 1],
              'Stop must immediately restore mesh scale before B snapshots temporary animation state',
            );
            assert.equal(animMesh.visible, true, 'Stop must immediately restore mesh visibility before B snapshots');
            assert.equal(hudEl.classList.contains('hud-hidden'), true, 'Stop must hide construction HUD immediately (no stuck HUD)');

            // Turn B now commits scale=[3,3,3] and visible=false on the real SceneManager mesh
            animMesh.scale.set(3, 3, 3);
            animMesh.visible = false;

            // Now release A's pending controlled RAF callbacks so A settles late
            while (rafQueue.length > 0) {
              const cb = rafQueue.shift();
              cb(performance.now() + 1000);
            }

            const ok = await withBoundedTimeout(pExec, 1000);
            assert.equal(ok, false, 'executeGeneratedCode stopped during animation must return false');
            assert.deepEqual(
              [animMesh.scale.x, animMesh.scale.y, animMesh.scale.z],
              [3, 3, 3],
              'Late A animation settle must NOT overwrite B committed scale [3,3,3]',
            );
            assert.equal(animMesh.visible, false, 'Late A animation settle must NOT overwrite B committed visible=false');
            assert.equal(hudEl.classList.contains('hud-hidden'), true, 'HUD must remain hidden after A settles');
            assert.deepEqual(copilot.conversationContext.createdObjects, ['BEFORE_ANIM'], 'Stopped execution must NOT overwrite createdObjects');
            assert.equal(sceneUpdatedEvents, eventsBeforeStop, 'Stopped execution must NOT dispatch post-animation blender:scene-updated');
            assert.equal(outlinerRenders, outlinerBeforeStop, 'Stopped execution must NOT re-render outliner after Stop');
            assert.equal(inspectorUpdates, inspectorBeforeStop, 'Stopped execution must NOT update inspector after Stop');
            recordMode('CONC-D-07b', 'raw', { evidence: true });
          });
        } finally {
          while (rafQueue.length > 0) {
            try { rafQueue.shift()(performance.now() + 1000); } catch (_) {}
          }
          globalThis.window = origWin;
          if (origDoc === undefined) delete globalThis.document;
          else globalThis.document = origDoc;
          if (origRaf === undefined) delete globalThis.requestAnimationFrame;
          else globalThis.requestAnimationFrame = origRaf;
          host.cleanup();
        }
      },
    }),
  ];
}

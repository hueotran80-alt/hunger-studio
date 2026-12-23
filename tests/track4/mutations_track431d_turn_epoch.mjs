/**
 * Track 4.3.1D Single-Cause Adversarial Mutation Table (9 groups / 25 independent cases).
 * Every mutation targets ONE production fault, verifies activation hits >= 1,
 * and asserts exact causal FAIL reason (rejecting ERROR, TypeError, timeout, and fixture crashes).
 */

export const D_MUTATABLE_SUFFIXES = Object.freeze([
  '/js/ai/turn-epoch-controller.js',
  '/js/ai/ai-copilot.js',
  '/js/ai/agent-tool-bridge.js',
  '/js/ai/bridge-stream-transport.js',
  '/js/ai/ai-request-policy.js',
  '/js/ai/copilot-runtime.js',
  '/js/core/mutation-guard.js',
  '/js/agent/agent-core.js',
  '/js/agent/agent-api.js',
]);

const TC = 'js/ai/turn-epoch-controller.js';
const CP = 'js/ai/ai-copilot.js';
const BR = 'js/ai/agent-tool-bridge.js';
const PO = 'js/ai/ai-request-policy.js';
const RT = 'js/ai/copilot-runtime.js';
const MG = 'js/core/mutation-guard.js';
const AC = 'js/agent/agent-core.js';
const AA = 'js/agent/agent-api.js';

export const EXPECTED_TRACK431D_MUTATION_GROUPS = 9;
export const EXPECTED_TRACK431D_MUTATION_COUNT = 32;

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, kind: 'esm', targetFile, targetProbe, expectedStatus: 'FAIL', reason, anchor, replace });
}

export function buildTrack431dMutations() {
  return [
    // M-D-01: Turn admission & Stop release (zero outer isGenerating masking)
    esm('M-D-01a', TC, 'CONC-D-01', /Active A before Stop must block B/,
      /if \(activeTurn !== null\) return null;/,
      (hit) => `if (activeTurn !== null) { (${hit}); }`),
    esm('M-D-01b', CP, 'CONC-D-01', /Stop must release isGenerating immediately/,
      /this\.isGenerating = false;\n\s*if \(prev\) prev\.destroyStreamUi\(\);/,
      (hit) => `(${hit}); this.isGenerating = true; if (prev) prev.destroyStreamUi();`),

    // M-D-02: Turn ownership & stale finally isolation (during_b & after_b)
    esm('M-D-02a', TC, 'CONC-D-02a', /during_b — late A finally must NOT reset isGenerating of B/,
      /if \(!turn \|\| activeTurn !== turn\) return false;/,
      (hit) => `if (!turn || activeTurn !== turn) { (${hit}); return true; }`),
    esm('M-D-02b', CP, 'CONC-D-02b', /after_b — late A must settle aborted=true|after_b — late A contaminated botMessages/,
      /catch \(err\) \{\n\s*if \(!turn\.isActive\(\)\) \{\n\s*if \(turn\.isCurrent\(\)\) this\._hideThinking\(\);\n\s*return buildAbortedReturn\(err\);\n\s*\}/,
      (hit) => `catch (err) { if ((${hit}), this._userAborted) { if (turn.isCurrent()) this._hideThinking(); return buildAbortedReturn(err); }`),

    // M-D-03: Chained stops finally ownership check in handleUserSubmit
    esm('M-D-03a', CP, 'CONC-D-03', /Late B must not reset C/,
      /finally \{\n\s*turn\.destroyStreamUi\(\);\n\s*if \(this\._turnController\.finishTurn\(turn\)\) \{\n\s*this\._activeTurnPlan = null;\n\s*this\._activeAbortController = null;\n\s*this\.isGenerating = false;\n\s*this\.sendBtn\.disabled = false;\n\s*if \(this\.stopBtn\) this\.stopBtn\.hidden = true;\n\s*this\.textarea\.focus\(\);\n\s*\}/,
      (hit) => `finally { turn.destroyStreamUi(); if (this._turnController.finishTurn(turn) || ((${hit}), true)) { this._activeTurnPlan = null; this._activeAbortController = null; this.isGenerating = false; this.sendBtn.disabled = false; if (this.stopBtn) this.stopBtn.hidden = true; this.textarea.focus(); }`),

    // M-D-04: BYOK revocation & managed auth policy barrier (unmasked)
    esm('M-D-04a', TC, 'CONC-D-04a', /Stop must immediately revoke Turn A credentialRef/,
      /turn\.revokeCredentials\(\);/,
      (hit) => `(${hit});`),
    esm('M-D-04b', PO, 'CONC-D-04b', /Managed turnPlan with cancelled turn must fail with E_ABORTED|Missing expected rejection/,
      /\|\| \(turnPlan\?\.turn \? !turnPlan\.turn\.isActive\(\) : copilot\?\._userAborted\)/,
      (hit) => `|| ((${hit}), Boolean(copilot?._userAborted))`),

    // M-D-05: CopilotRuntime cancellation & 4-direction scene write lease
    esm('M-D-05a', RT, 'CONC-D-05a', /CSP fetch must receive AbortSignal/,
      /policyResponse = await fetch\(workerURL\.href, \{ credentials: 'same-origin', signal: signal \|\| assetAbort\.signal \}\);/,
      (hit) => `(${hit}); policyResponse = await fetch(workerURL.href, { credentials: 'same-origin' });`),
    esm('M-D-05b', RT, 'CONC-D-05b', /Stop must abort liveAbort signal passed to live command #1/,
      /session\.liveAbort\?\.abort\(cancelErr\);/,
      (hit) => `(${hit});`),
    esm('M-D-05c', RT, 'CONC-D-05c', /Stop right before sm\.endBatch\(\) must reject E_CANCELLED|Missing expected rejection/,
      /const preCommitAborted = Boolean\(session\.stopped \|\| signal\?\.aborted \|\| liveAbort\.signal\.aborted\);/,
      (hit) => `const preCommitAborted = ((${hit}), false);`),
    esm('M-D-05d', AC, 'CONC-D-05d', /TxManager\.begin must reject while SceneManager\._batchStack is open/,
      /const openBatchOnScene = Array\.isArray\(smRef\?\._batchStack\) && smRef\._batchStack\.length > 0;/,
      (hit) => `const openBatchOnScene = ((${hit}), false);`),
    esm('M-D-05e', MG, 'CONC-D-05d', /Runtime->Bridge B must succeed after A unwind/,
      /if \(!existing\.isUnwinding\(\)\) \{/,
      (hit) => `if ((${hit}), true) {`),
    esm('M-D-05f', RT, 'CONC-D-05b', /Stop during live command #1 must reject E_CANCELLED/,
      /const cancelled = Boolean\(context\.session\?\.stopped \|\| signal\?\.reason\?\.code === 'E_CANCELLED'\);/,
      (hit) => `const cancelled = ((${hit}), false);`),
    esm('M-D-05g', RT, 'CONC-D-05e', /Owned batch mesh must roll back|ownedBatch rollback must NOT pop foreign batch|ownedBatch rollback must NEVER undo foreign batch commands|Owned batch mesh must be undone/,
      /const batchIdx = Array\.isArray\(stack\) \? stack\.lastIndexOf\(ownedBatch\) : -1;\n\s*const batch = batchIdx >= 0 \? stack\.splice\(batchIdx, 1\)\[0\] : null;/,
      (hit) => `(${hit}); const batch = Array.isArray(stack) ? stack.pop() : null;`),
    esm('M-D-05h', RT, 'CONC-D-05e', /Late A dispatchLiveCommands\.finally must NOT undo CommittedMesh_B/,
      /if \(context\.isTxOwner && !context\.isTxOwner\(\)\) \{\n\s*context\._allowLiveExecuteCommand = prevAllowCmd;\n\s*continue;\n\s*\}/,
      (hit) => `if (context.isTxOwner && !context.isTxOwner()) { (${hit}); }`),
    esm('M-D-05i', RT, 'CONC-D-05e', /Foreign batch on top of _batchStack must fail-closed/,
      /const batchStack = sm\._batchStack;\n\s*if \(!Array\.isArray\(batchStack\) \|\| batchStack\.at\(-1\) !== ownedBatch\) \{\n\s*throw runtimeError\('E_TX_CONFLICT', 'Foreign scene batch detected on top of SceneManager batch stack before commit\.'\);\n\s*\}/,
      (hit) => `const batchStack = sm._batchStack; if (!Array.isArray(batchStack) || batchStack.at(-1) !== ownedBatch) { (${hit}); }`),
    esm('M-D-05j', AA, 'CONC-D-05e', /Unowned write must NOT inherit activeOwnerToken of a non-explicit tx/,
      /\(rootTx\?\.explicit === true/,
      (hit) => `(((${hit}), true)`),
    esm('M-D-05k', BR, 'CONC-D-05e', /Independent Bridge turn must NOT piggyback on open explicit tx/,
      /ownerToken: Symbol\(`bridge:\$\{toolId\}`\),/,
      (hit) => `ownerToken: ((${hit}), null),`),

    // M-D-06: Tool cancellation, microtask dispatch guard, E_NEEDS_CONFIRM, app.js:758 & partialSideEffects
    esm('M-D-06a', BR, 'CONC-D-06a', /Public sendPrompt must preserve partialSideEffects=true/,
      /if \(partialSideEffects\) \{\n\s*abortErr\.partialSideEffects = true;\n\s*abortErr\.committedTxIds = committedTxIds;\n\s*\}/,
      (hit) => `if (partialSideEffects) { (${hit}); }`),
    esm('M-D-06b', BR, 'CONC-D-06b', /Late approve=true after Stop must execute fn 0 times|Aborted during approve must fail|Microtask abort before dispatch/,
      /if \(signal\?\.aborted\) \{\n\s*throw Object\.assign\(new Error\('Đã dừng yêu cầu AI theo thao tác của bạn\.'\), \{ code: 'E_ABORTED' \}\);\n\s*\}/,
      (hit) => `if (signal?.aborted) { (${hit}); }`),
    esm('M-D-06c', BR, 'CONC-D-06c', /return_err: (Aborted E_NEEDS_CONFIRM must fail|onConfirmedDestructive must run 0 times)/,
      /if \(!result\.ok && destructive && result\.error\?\.code === 'E_NEEDS_CONFIRM' && onConfirmedDestructive\) \{\n\s*if \(signal\?\.aborted\) return fail\(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn\.'\);/,
      (hit) => `if (!result.ok && destructive && result.error?.code === 'E_NEEDS_CONFIRM' && onConfirmedDestructive) { if (signal?.aborted) { (${hit}); }`),
    esm('M-D-06d', BR, 'CONC-D-06c', /throw_err: (Aborted E_NEEDS_CONFIRM must fail|onConfirmedDestructive must run 0 times)/,
      /if \(destructive && code === 'E_NEEDS_CONFIRM' && onConfirmedDestructive\) \{\n\s*if \(signal\?\.aborted\) return fail\(toolId, 'E_ABORTED', 'Đã dừng yêu cầu AI theo thao tác của bạn\.'\);/,
      (hit) => `if (destructive && code === 'E_NEEDS_CONFIRM' && onConfirmedDestructive) { if (signal?.aborted) { (${hit}); }`),
    esm('M-D-06e', BR, 'CONC-D-06d', /Aborted scene\.delete after await scene\.info must (return null|call sm\.removeObject 0 times)/,
      /if \(signal\?\.aborted \|\| !obj\) return null;/,
      (hit) => `if (signal?.aborted) { (${hit}); } if (!obj) return null;`),
    // A missing loop signal still breaks the late-resolving hop after a real commit.
    // A rejected transport can now recover the commit metadata independently.
    esm('M-D-06f', BR, 'CONC-D-06a', /^late_resolve: Hop 2 abort after committed Hop 1 must preserve partialSideEffects=true/,
      /onEvent: guardedOnEvent,\n\s*signal,\n\s*streamHooks,/,
      (hit) => `onEvent: guardedOnEvent, signal: ((${hit}), null), streamHooks,`),
    esm('M-D-06g', BR, 'CONC-D-06a', /reject: Hop 2 abort after committed Hop 1 must preserve partialSideEffects=true/,
      /catch \(chatErr\) \{\n\s*if \(signal\?\.aborted\) \{\n\s*assertNotAborted\(\);\n\s*\}\n\s*throw chatErr;\n\s*\}/,
      (hit) => `catch (chatErr) { if (signal?.aborted) { (${hit}); } throw chatErr; }`),

    // M-D-07: Vision Refine & Post-Animation guards
    esm('M-D-07a', CP, 'CONC-D-07a', /Stopped Vision Refine must NEVER call executeGeneratedCode|Stopped Vision Refine must not succeed/,
      /const upgraded = await this\._callWithFailover\(plan\.provider, critiquePrompt, visionImages, null, plan\);\n\s*if \(activeTurn && !activeTurn\.isActive\(\)\) return \{ ok: false, aborted: true, reason: 'Aborted by user' \};/,
      (hit) => `const upgraded = await this._callWithFailover(plan.provider, critiquePrompt, visionImages, null, plan); if (activeTurn && !activeTurn.isActive()) { (${hit}); }`),
    esm('M-D-07b', CP, 'CONC-D-07a', /Late _runInteractiveVisionRefine finally must NOT reset B isGenerating/,
      /if \(this\._turnController\.finishTurn\(turn\)\) \{\n\s*this\._activeTurnPlan = null;\n\s*this\._activeAbortController = null;\n\s*this\.isGenerating = false;\n\s*if \(this\.sendBtn\) this\.sendBtn\.disabled = false;\n\s*if \(this\.stopBtn\) this\.stopBtn\.hidden = true;\n\s*\}/,
      (hit) => `if (this._turnController.finishTurn(turn) || ((${hit}), true)) { this._activeTurnPlan = null; this._activeAbortController = null; this.isGenerating = false; if (this.sendBtn) this.sendBtn.disabled = false; if (this.stopBtn) this.stopBtn.hidden = true; }`),
    esm('M-D-07c', CP, 'CONC-D-07b', /executeGeneratedCode stopped during animation must return false|Stopped execution must NOT/,
      /await this\._playHumanConstructionSequence\(newCreatedObjects, sm, scene, turn\);\n\s*if \(turn && !turn\.isActive\(\)\) \{\n\s*try \{ result\.stop\?\.\(\); \} catch \(_\) \{\}\n\s*return false;\n\s*\}\n\s*\} else if \(newCreatedObjects\.length > 0\) \{\n\s*const firstRoot = newCreatedObjects\.find\(\(object\) => object\.parent === sm\.rootContainer\) \|\| newCreatedObjects\[0\];\n\s*try \{ sm\.select\(firstRoot, false\); \} catch \(_\) \{\}\n\s*\}\n\s*if \(turn && !turn\.isActive\(\)\) \{\n\s*try \{ result\.stop\?\.\(\); \} catch \(_\) \{\}\n\s*return false;\n\s*\}/,
      (hit) => `await this._playHumanConstructionSequence(newCreatedObjects, sm, scene, turn); if (turn && !turn.isActive()) { (${hit}); } } else if (newCreatedObjects.length > 0) { const firstRoot = newCreatedObjects.find((object) => object.parent === sm.rootContainer) || newCreatedObjects[0]; try { sm.select(firstRoot, false); } catch (_) {} }`),
    esm('M-D-07d', CP, 'CONC-D-07b', /Late A animation settle must NOT overwrite B committed scale/,
      /if \(!cleanedUp && animToken === this\._buildAnimToken\) \{\n\s*restoreOwnerState\(\{ hideHud: isCancelled\(\) \}\);\n\s*\}/,
      (hit) => `(${hit}); for (const [m, st] of originalState.entries()) { m.scale.copy(st.scale); m.visible = st.visible; }`),

    // M-D-08: Stop synchronous reentrancy & Stream UI Controller isolation
    esm('M-D-08a', CP, 'CONC-D-08', /Stop reentrancy must NOT (clobber B isGenerating|abort B newly created AbortController)/,
      /if \(this\._activeAbortController === capturedAbort\) this\._activeAbortController = null;\n\s*if \(this\._activeTurnPlan === capturedPlan\) this\._activeTurnPlan = null;\n\s*this\.isGenerating = false;\n\s*if \(prev\) prev\.destroyStreamUi\(\);\n\s*else this\._destroyLiveStreamBubble\(\);\n\s*this\._hideThinking\(\);\n\s*if \(this\.sendBtn\) this\.sendBtn\.disabled = false;\n\s*if \(this\.stopBtn\) this\.stopBtn\.hidden = true;\n\n\s*if \(prev\) prev\.finalizeCancel\(\);/,
      (hit) => `if (prev) prev.finalizeCancel(); (${hit}); this._activeAbortController = null; this._activeTurnPlan = null; this.isGenerating = false; if (prev) prev.destroyStreamUi(); else this._destroyLiveStreamBubble(); this._hideThinking(); if (this.sendBtn) this.sendBtn.disabled = false; if (this.stopBtn) this.stopBtn.hidden = true;`),
    esm('M-D-08b', CP, 'CONC-D-08', /Late A delta must NOT (spawn a new stream bubble|render into bubbleB)/,
      /const isOwnerActive = \(\) => !destroyed && \(!turn \|\| turn\.isActive\(\)\);/,
      (hit) => `const isOwnerActive = () => ((${hit}), true);`),

    // M-D-09: Runner mode-omission self-integrity
    {
      id: 'M-D-09a',
      kind: 'runner',
      targetProbe: 'CONC-D-01',
      expectedStatus: 'FAIL',
      reason: /CONC-D-01: executedModes mismatch/,
    },
  ];
}

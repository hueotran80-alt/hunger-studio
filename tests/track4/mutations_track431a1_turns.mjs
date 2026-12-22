/**
 * 14 groups / 41 independent adversarial mutations for Track 4.3.1A1:
 * - 40 production ESM mutations (ai-copilot.js, conversation-turns.js, studio-bridge.js)
 * - 1 runner mode-omission mutation (M-A1-14a)
 */

const CP = 'js/ai/ai-copilot.js';
const CT = 'js/ai/conversation-turns.js';
const SB = 'js/core/studio-bridge.js';

function mut(id, targetFile, targetProbe, expectedStatus, reason, anchor, replace) {
  return Object.freeze({ id, kind: 'esm', targetFile, targetProbe, expectedStatus, reason, anchor, replace });
}

export const EXPECTED_TRACK431A1_MUTATION_GROUPS = 14;
export const EXPECTED_TRACK431A1_MUTATION_COUNT = 41;

export function buildTrack431a1Mutations() {
  return [
    // M-A1-01: Double-push before LLM call (Raw + Bridged)
    mut('M-A1-01a', CP, 'DUP-TURN-01a', 'FAIL', /raw: expected 1 user message in req\[0\], got 2/,
      /const pendingTurn = createPendingUserTurn\(effectivePrompt\);/,
      (hit) => `const pendingTurn = createPendingUserTurn(effectivePrompt); if (!this.__agentToolBridge) { (${hit}); this.conversationContext.turns.push({ role: 'user', text: effectivePrompt, timestamp: Date.now() }); }`),
    mut('M-A1-01b', CP, 'DUP-TURN-01a', 'FAIL', /bridged: expected 1 user message in req\[0\], got 2/,
      /const pendingTurn = createPendingUserTurn\(effectivePrompt\);/,
      (hit) => `const pendingTurn = createPendingUserTurn(effectivePrompt); if (this.__agentToolBridge) { (${hit}); this.conversationContext.turns.push({ role: 'user', text: effectivePrompt, timestamp: Date.now() }); }`),

    mut('M-A1-01c', CT, 'DUP-TURN-01a', 'FAIL', /missing system prompt/,
      /const messages = \[\{ role: 'system', content: systemPrompt \}\];/,
      (hit) => `${hit}; const messages = [];`),

    // M-A1-02: Over-dedup against most recent user turn (activates on atomic [user, assistant] history)
    mut('M-A1-02a', CT, 'DUP-TURN-02', 'FAIL', /repeated user turn expected 2 user messages in req\[1\], got 1/,
      /if \(Array\.isArray\(images\) && images\.length > 0\) \{/,
      (hit) => `const prevUsers = messages.filter((m) => m.role === 'user'); const lastUser = prevUsers[prevUsers.length - 1]; if (lastUser && lastUser.content === userPrompt) { (${hit}); return messages; } if (Array.isArray(images) && images.length > 0) {`),
    mut('M-A1-02b', CT, 'DUP-TURN-02', 'FAIL', /repeated user turn expected 2 user messages in req\[1\], got 1/,
      /for \(const turn of selectHistoryWindow\(committedTurns, maxHistoryEntries\)\) \{/,
      (hit) => `for (const turn of selectHistoryWindow(committedTurns, maxHistoryEntries)) { if (turn.role === 'user' && turn.text === userPrompt) { (${hit}); continue; }`),

    // M-A1-03: Double-commit guard disabled + intermediate assistant duplicate on retry
    mut('M-A1-03a', CT, 'DUP-TURN-10c', 'FAIL', /double-commit must return false and keep turns\.length === 2/,
      /if \(!pendingTurn \|\| pendingTurn\.committed === true\) return false;/,
      (hit) => `if (pendingTurn?.committed === true) { (${hit}); } else if (!pendingTurn) return false;`),
    mut('M-A1-03b', CP, 'DUP-TURN-03', 'FAIL', /expected 2 committed turns after retry, got 3/,
      /if \(retryRes && \(retryRes\.code \|\| retryRes\._toolCallsCount > 0\)\) \{\n\s*result = retryRes;/,
      (hit, full) => `${full} (${hit}); this.conversationContext.turns.push({ role: 'assistant', text: 'RetryProseDup', code: null, timestamp: Date.now() });`),

    // M-A1-04: Retry / Repair prompt contamination in turns
    mut('M-A1-04a', CP, 'DUP-TURN-03', 'FAIL', /fixPrompt must not appear in committed turns/,
      /const retryRes = await this\._callWithFailover\(turnPlan\.provider, fixPrompt, \[\], null, turnPlan\);/,
      (hit, full) => `pendingTurn.text = fixPrompt; (${hit}); ${full}`),
    mut('M-A1-04b', CP, 'DUP-TURN-08b', 'FAIL', /repairPrompt must not appear in committed turns/,
      /const repaired = await this\._callWithFailover\(turnPlan\.provider, repairPrompt, \[\], null, turnPlan\);/,
      (hit, full) => `pendingTurn.text = repairPrompt; (${hit}); ${full}`),

    // M-A1-05: Image-only empty user text & stale image leak
    mut('M-A1-05a', CP, 'DUP-TURN-04b', 'FAIL', /image-only turn must not commit empty user text/,
      /const pendingTurn = createPendingUserTurn\(effectivePrompt\);/,
      (hit) => `const pendingTurn = createPendingUserTurn(rawPrompt || ((${hit}), ''));`),
    mut('M-A1-05b', CT, 'DUP-TURN-04a', 'FAIL', /turn 2 text-only must not carry prior image_url/,
      /if \(Array\.isArray\(images\) && images\.length > 0\) \{/,
      (hit) => `if ((Array.isArray(images) && images.length > 0) || (Array.isArray(committedTurns) && committedTurns.length > 0 && ((${hit}), images = [{ dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP8nyLHwMDAxAAGABMXAYXk0UpBAAAAAElFTkSuQmCC' }], true))) {`),

    mut('M-A1-05c', CT, 'DUP-TURN-04a', 'FAIL', /invalid image caption or payload/,
      /parts\.push\(\{ type: 'text', text: userPrompt \}\);/,
      (hit) => `${hit};`),
    mut('M-A1-05d', CT, 'DUP-TURN-04b', 'FAIL', /invalid image-only payload/,
      /url: img.dataUrl/,
      (hit) => `url: (${hit}, '')`),

    // M-A1-06: Lost committed history
    mut('M-A1-06a', CT, 'DUP-TURN-02', 'FAIL', /missing prior committed history in req\[1\]/,
      /for \(const turn of selectHistoryWindow\(committedTurns, maxHistoryEntries\)\)/,
      (hit) => `for (const turn of (committedTurns?.length ? ((${hit}), []) : []))`),

    // M-A1-07: Error/abort/empty contamination & failure history reset
    mut('M-A1-07a', CP, 'DUP-TURN-05a', 'FAIL', /history mutated after HTTP 500 failure/,
      /return \{\n\s*ok: false,\n\s*error: redactSecrets\(this\._lastExecutionError\?\.message \|\| safeErrMsg \|\| 'AI request failed'\),/,
      (hit, full) => `(${hit}); this.conversationContext.turns.push({ role: 'user', text: pendingTurn.text, timestamp: Date.now() }); ${full}`),
    mut('M-A1-07b', CP, 'DUP-TURN-05b', 'FAIL', /history mutated after user abort/,
      /catch \(err\) \{\n\s*if \(!turn\.isActive\(\)\) \{\n\s*if \(turn\.isCurrent\(\)\) this\._hideThinking\(\);\n\s*return buildAbortedReturn\(err\);\n\s*\}/,
      (hit, full) => full.replace('return buildAbortedReturn(err);', `(${hit}); this.conversationContext.turns.push({ role: 'user', text: pendingTurn.text, timestamp: Date.now() }); return buildAbortedReturn(err);`)),
    mut('M-A1-07c', CP, 'DUP-TURN-05c', 'FAIL', /history mutated after transport-empty failure/,
      /console\.error\('\[AICopilot Error\]', safeErrMsg\);/,
      (hit, full) => `if (/nội dung rỗng/.test(err?.message || '')) { (${hit}); this.conversationContext.turns.push({ role: 'user', text: pendingTurn.text, timestamp: Date.now() }); } ${full}`),
    mut('M-A1-07d', CP, 'DUP-TURN-05d', 'FAIL', /history mutated after parsed-empty response/,
      /const emptyMsg = 'AI chưa tạo được mã cho yêu cầu này\. Hãy thử mô tả chi tiết hơn\.';/,
      (hit, full) => `(${hit}); this.conversationContext.turns.push({ role: 'user', text: pendingTurn.text, timestamp: Date.now() }); ${full}`),
    mut('M-A1-07e', CP, 'DUP-TURN-05a', 'FAIL', /history mutated after HTTP 500 failure/,
      /console\.error\('\[AICopilot Error\]', safeErrMsg\);/,
      (hit, full) => `if (/Injected 500/.test(err?.message || '')) { (${hit}); this.conversationContext.turns = []; } ${full}`),

    // M-A1-08: Sliding window wrong direction & boundary leading assistant leak
    mut('M-A1-08a', CT, 'DUP-TURN-06a', 'FAIL', /expected sliding window U3\.\.A5/,
      /const window = valid\.slice\(-maxHistoryEntries\);/,
      (hit) => `const window = valid.length > maxHistoryEntries ? ((${hit}), valid.slice(0, maxHistoryEntries)) : valid.slice(-maxHistoryEntries);`),
    mut('M-A1-08b', CT, 'DUP-TURN-06b', 'FAIL', /first history message in window must be role="user"/,
      /if \(valid\.length > maxHistoryEntries && window\.length > 0 && window\[0\]\.role === 'assistant'\) \{\n\s*return window\.slice\(1\);\n\s*\}/,
      (hit) => `if (valid.length > maxHistoryEntries && window.length > 0 && window[0].role === 'assistant') { (${hit}); return window; }`),

    // M-A1-09: Sequential stale pending turn ownership leak
    mut('M-A1-09a', CP, 'DUP-TURN-05a', 'FAIL', /stale pending user text leaked into turn 3/,
      /const pendingTurn = createPendingUserTurn\(effectivePrompt\);/,
      (hit) => `const pendingTurn = (this._stalePending && !this._stalePending.committed) ? ((${hit}), this._stalePending) : (this._stalePending = createPendingUserTurn(effectivePrompt));`),

    // M-A1-10: Local-3D, STEM-local, Blocked, and Repair-Failed false outcomes/commits
    mut('M-A1-10a', CP, 'DUP-TURN-09a', 'FAIL', /autoRunCode=false local-3d must report executed=false/,
      /if \(!allowLocalCodeExecution\) \{[\s\S]*?return \{\s*ok: true,\s*fallback: 'local-3d',[\s\S]*?executionStatus: 'not_executed',\s*\};\s*\}/,
      (hit) => `if (!allowLocalCodeExecution) { (${hit}); this._hideThinking(); commitCompletedTurn(this.conversationContext, turnsRef, pendingTurn, { text: localPlan.explanation, code: localPlan.code, executed: true }); return { ok: true, fallback: 'local-3d', explanation: localPlan.explanation, code: localPlan.code, executed: true, executionStatus: 'executed' }; }`),
    mut('M-A1-10b', CP, 'DUP-TURN-09d', 'FAIL', /abort during local-3d must return aborted=true/,
      /const ranLocal = await this\.executeGeneratedCode\(localPlan\.code, \{ turn \}\);\n\s*if \(!turn\.isActive\(\)\) \{\n\s*if \(turn\.isCurrent\(\)\) this\._hideThinking\(\);\n\s*return buildAbortedReturn\(\);\n\s*\}/,
      (hit) => `const ranLocal = await this.executeGeneratedCode(localPlan.code, { turn }); if (!turn.isActive()) { (${hit}); }`),
    mut('M-A1-10c', CP, 'DUP-TURN-09c', 'FAIL', /history mutated after local-3d execution failure/,
      /this\._hideThinking\(\);\n\s*if \(ranLocal\) \{/,
      (hit, full) => `${full.replace('this._hideThinking();', `if (!ranLocal) { (${hit}); commitCompletedTurn(this.conversationContext, turnsRef, pendingTurn, { text: localPlan.explanation, code: localPlan.code, executed: false }); } this._hideThinking();`)}`),
    mut('M-A1-10d', CP, 'DUP-TURN-09f', 'FAIL', /dead stem-local fallback must NOT succeed|failed instructional turn must not mutate 3D turns/,
      /const localPlan = allowLocalFallback \? this\._buildLocalProceduralFallback\(effectivePrompt\) : null;/,
      (hit) => `if (allowLocalFallback && typeof window !== 'undefined' && window.stemTutor && /hướng\\s+dẫn/i.test(effectivePrompt)) { (${hit}); return { ok: true, fallback: 'stem-local', explanation: 'mut', code: null, executed: false, executionStatus: 'not_executed' }; } const localPlan = allowLocalFallback ? this._buildLocalProceduralFallback(effectivePrompt) : null;`),
    mut('M-A1-10e', CP, 'DUP-TURN-09e1', 'FAIL', /blocked code must not be committed/,
      /\} else if \(this\._lastExecutionError\?\.blocked\) \{\n\s*this\._hideThinking\(\);\n\s*this\._updateContextBadge\(\);\n\s*return \{\n\s*ok: false,\n\s*blocked: true,\n\s*error: this\._lastExecutionError\.message \|\| 'Code blocked by security guard',[\s\S]*?code: null,\n\s*\};/,
      (hit) => `} else if (this._lastExecutionError?.blocked) { (${hit}); commitCompletedTurn(this.conversationContext, turnsRef, pendingTurn, { text: finalExplanation || '', code: finalCode, executed: false }); executionStatus = 'not_executed';`),
    mut('M-A1-10f', CP, 'DUP-TURN-09e2', 'FAIL', /repair-failed code must not be committed/,
      /if \(executionStatus === 'not_executed' \|\| executionStatus === 'executed' \|\| executionStatus === 'repaired'\) \{\n\s*commitCompletedTurn/,
      (hit) => `if (executionStatus === 'failed') { (${hit}); } if (true) { commitCompletedTurn`),

    // M-A1-11: History reset ownership check bypassed during in-flight turn
    mut('M-A1-11a', CT, 'DUP-TURN-10a', 'FAIL', /in-flight response resurrected cleared clearConversationOnly turns/,
      /if \(conversationContext\.turns !== expectedTurnsRef\) return false;/,
      (hit) => `if (conversationContext.turns !== expectedTurnsRef) { (${hit}); }`),
    mut('M-A1-11b', CT, 'DUP-TURN-10b', 'FAIL', /in-flight response resurrected cleared clearSceneAndContext turns/,
      /if \(conversationContext\.turns !== expectedTurnsRef\) return false;/,
      (hit) => `if (conversationContext.turns !== expectedTurnsRef) { (${hit}); }`),

    // M-A1-12: Vision QA Pass 2 overwrite/leak/failure loss
    mut('M-A1-12a', CP, 'DUP-TURN-08c', 'FAIL', /turn 2 payload must serialize pass2Code without critiquePrompt/,
      /if \(refined\?\.ok && refined\.code\) \{\n\s*finalCode = refined\.code;/,
      (hit) => `if (refined?.ok && refined.code) { (${hit});`),
    mut('M-A1-12b', CP, 'DUP-TURN-08c', 'FAIL', /critiquePrompt must not appear in committed turns/,
      /if \(refined\?\.ok && refined\.code\) \{\n\s*finalCode = refined\.code;/,
      (hit) => `if (refined?.ok && refined.code) { (${hit}); pendingTurn.text = 'VISION SELF-CRITIQUE PASS leak'; finalCode = refined.code;`),
    mut('M-A1-12c', CP, 'DUP-TURN-08d1', 'FAIL', /vision Pass 2 failure must preserve pass1Code in turns/,
      /console\.warn\('\[AICopilot Vision QA\] Pass 2 skipped cleanly; keeping Pass 1 result:', visErr\?\.message \|\| visErr\);/,
      (hit, full) => `${full} (${hit}); executionStatus = 'failed';`),

    // M-A1-13: Assistant code serialization, proposed-only note, and StudioBridge fail-closed consumer checks
    mut('M-A1-13a', CT, 'DUP-TURN-01b', 'FAIL', /missing serialized assistant code block in req\[1\]/,
      /if \(turn\.role === 'assistant' && turn\.code\) \{\n\s*content = [^\n]+;/,
      (hit) => `if (turn.role === 'assistant' && turn.code) { content = ((${hit}), turn.text);`),
    mut('M-A1-13b', CT, 'DUP-TURN-01b', 'FAIL', /missing proposed-only annotation in req\[1\]/,
      /if \(turn\.executed === false\) \{\n\s*content \+= `\\n\$\{PROPOSED_ONLY_NOTE\}`;\n\s*\}/,
      (hit) => `if (turn.executed === false) { (${hit}); }`),
    mut('M-A1-13c', SB, 'DUP-TURN-09g', 'FAIL', /StudioBridge\(generate\) must return success=false/,
      /case 'generate': \{\n\s*return buildStudioGenerateDisabledPayload\(\);/,
      (hit) => `case 'generate': { (${hit}); return { success: true, ok: true, code: 'OK' };`),
    mut('M-A1-13d', SB, 'DUP-TURN-09g', 'FAIL', /StudioBridge\(generate\) must return E_DISABLED/,
      /case 'generate': \{\n\s*return buildStudioGenerateDisabledPayload\(\);/,
      (hit) => `case 'generate': { (${hit}); return { success: false, ok: false, code: 'E_UNKNOWN', error: { code: 'E_UNKNOWN', message: 'mut' } };`),
    mut('M-A1-13e', SB, 'DUP-TURN-08f', 'FAIL', /StudioBridge\(generate\) must stay disabled|StudioBridge\(generate\) must return E_DISABLED/,
      /case 'generate': \{\n\s*return buildStudioGenerateDisabledPayload\(\);/,
      (hit) => `case 'generate': { (${hit}); return { success: true, ok: true, code: 'OK' };`),
    mut('M-A1-13f', CP, 'DUP-TURN-08f', 'FAIL', /tool outcome mismatch: write/,
      /toolCommitId: result\.toolCommitId,/,
      (hit) => `toolCommitId: result.toolCommitId ? ((${hit}), undefined) : undefined,`),
    mut('M-A1-13g', CP, 'DUP-TURN-05a', 'FAIL', /stale execution failure leaked/,
      /const pendingTurn = createPendingUserTurn\(effectivePrompt\);\s*this\._lastExecutionError = null;/,
      (hit) => `const pendingTurn = createPendingUserTurn(effectivePrompt); if (this._lastExecutionError) (${hit});`),

    // M-A1-14: Runner mode-omission mutation (targets runner directly, not production ESM loader)
    Object.freeze({
      id: 'M-A1-14a',
      kind: 'runner',
      targetFile: 'tests/track4/probes_track431a1_turns_core.mjs',
      targetProbe: 'DUP-TURN-01a',
      expectedStatus: 'FAIL',
      reason: /Missing required mode "bridged" for DUP-TURN-01a/,
    }),
  ];
}

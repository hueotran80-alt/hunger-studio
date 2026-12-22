/**
 * Track 4.9A — Causal Mutation Gate (17 targeted non-redundant ESM mutations).
 * Complements historical gates (M-A2-13a, M-C-02c, M-C-02d) without overlap.
 * Covers backend/client/bridge validation, Anthropic part type, F01 in-flight privacy,
 * failover vision guard, draft preservation, readOnly placement, alignment, role routing & digest.
 */
import assert from 'node:assert/strict';
import { createTrack49aProbes } from './test_track49a_multimodal_intake.mjs';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { withBoundedTimeout } from './track4/track430_harness.mjs';

const MUTATABLE_SUFFIXES = Object.freeze([
  '/cloudflare/worker.js',
  '/cloudflare/cloud-bff.js',
  '/js/ai/provider-config.js',
  '/js/ai/anthropic-adapter.js',
  '/js/ai/ai-image-policy.js',
  '/js/ai/multimodal-intake.js',
  '/js/ai/multimodal-viewport-capture.js',
  '/js/ai/bridge-stream-transport.js',
  '/js/ai/conversation-turns.js',
  '/js/ai/scene-digest.js',
  '/js/ai/copilot-skills.js',
  '/js/ai/ai-copilot.js',
  '/js/core/scene-manager.js',
]);

async function loadDepsForProbe(probeId, importMut) {
  const deps = {};
  if (probeId === 'MM-01') {
    const [w, p] = await Promise.all([importMut('cloudflare/worker.js'), importMut('js/ai/ai-image-policy.js')]);
    deps.worker = w.default;
    deps.policyMod = p;
  } else if (probeId === 'MM-02') {
    const [p, b, c] = await Promise.all([
      importMut('js/ai/ai-image-policy.js'),
      importMut('js/ai/bridge-stream-transport.js'),
      importMut('js/ai/ai-copilot.js'),
    ]);
    deps.policyMod = p;
    deps.bridgeMod = b;
    deps.copilotMod = c;
  } else if (probeId === 'MM-03') {
    const [i, c] = await Promise.all([importMut('js/ai/multimodal-intake.js'), importMut('js/ai/ai-copilot.js')]);
    deps.intakeMod = i;
    deps.copilotMod = c;
  } else if (probeId === 'MM-04') {
    const [p, i, d, s, t] = await Promise.all([
      importMut('js/ai/ai-image-policy.js'),
      importMut('js/ai/multimodal-intake.js'),
      importMut('js/ai/scene-digest.js'),
      importMut('js/ai/copilot-skills.js'),
      importMut('js/ai/conversation-turns.js'),
    ]);
    deps.policyMod = p;
    deps.intakeMod = i;
    deps.digestMod = d;
    deps.skillsMod = s;
    deps.turnsMod = t;
  } else if (probeId === 'MM-05') {
    deps.copilotMod = await importMut('js/ai/ai-copilot.js');
  } else if (probeId === 'MM-06') {
    deps.SceneManager = (await importMut('js/core/scene-manager.js')).SceneManager;
    const [p, c] = await Promise.all([importMut('js/ai/ai-image-policy.js'), importMut('js/ai/ai-copilot.js')]);
    deps.policyMod = p;
    deps.copilotMod = c;
  }
  return deps;
}

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, targetFile, targetProbe, reason, anchor, replace });
}

const MUTATIONS = [
  // M-49A-01: Non-Anthropic Edge image validation bypass in provider-config.js
  esm('M-49A-01', 'js/ai/provider-config.js', 'MM-01',
    /Edge (?:gemini|openai|custom)\/.*expected 400|MUST NOT charge credits/,
    /if \(provider !== 'anthropic' && Array\.isArray\(body\.messages\)\) \{\n\s*const imgValidation = validateChatMessageImages\(body\.messages, \{ requireSignature: true \}\);/,
    (hit) => `if (provider !== 'anthropic' && Array.isArray(body.messages) && (${hit}, false)) {\n    const imgValidation = validateChatMessageImages(body.messages, { requireSignature: true });`),

  // M-49A-02: Binary magic-byte signature bypass in ai-image-policy.js
  esm('M-49A-02', 'js/ai/ai-image-policy.js', 'MM-01',
    /short stub AA== must fail|fake MIME must fail signature check|E_INVALID_IMAGE_SIGNATURE/,
    /if \(!detected \|\| detected !== mimeType\) \{/,
    (hit) => `if ((${hit}, false)) {`),

  // M-49A-03: Final UTF-8 JSON body size guard bypass in bridge-stream-transport.js
  esm('M-49A-03', 'js/ai/bridge-stream-transport.js', 'MM-02',
    /Bridged transport must fail closed with E_PAYLOAD_TOO_LARGE/,
    /const sizeCheck = validateSerializedChatBody\(bodyJson\);\n\s*if \(!sizeCheck\.ok\) \{/,
    (hit) => `const sizeCheck = validateSerializedChatBody(bodyJson);\n      if ((${hit}, false)) {`),

  // M-49A-04: Pre-network validation fails to preserve user draft & attachments in ai-copilot.js
  esm('M-49A-04', 'js/ai/ai-copilot.js', 'MM-03',
    /user draft prompt must be preserved|attached images must be preserved/,
    /const cleanErr = redactSecrets\(planErr\?\.message \|\| 'Cấu hình AI không hợp lệ\.'\);/,
    (hit) => `this.textarea.value = ''; this.attachedImages = []; ${hit}; const cleanErr = redactSecrets(planErr?.message || 'Cấu hình AI không hợp lệ.');`),

  // M-49A-05: clearConversationOnly / _clearTransientImages fails to wipe _lastHeroImages
  esm('M-49A-05', 'js/ai/ai-copilot.js', 'MM-05',
    /clearConversationOnly must clear _lastHeroImages|clearSceneAndContext must clear _lastHeroImages/,
    /_clearTransientImages\(\) \{\n\s*this\._intake\?\.clear\?\.\(\);\n\s*this\.attachedImages = \[\];\n\s*this\._pendingAttachmentCount = 0;\n\s*this\._lastHeroImages = \[\];/,
    (hit) => `_clearTransientImages() {\n    this._intake?.clear?.();\n    this.attachedImages = [];\n    this._pendingAttachmentCount = 0;\n    ${hit}; /* leak _lastHeroImages */`),

  // M-49A-06: Bypass post-load readOnly guard in placeImageAsReferencePlane (mid-load race)
  esm('M-49A-06', 'js/ai/ai-copilot.js', 'MM-06',
    /readOnly toggled mid-load must abort placement|readOnly mid-load abort must not insert/,
    /if \(this\._disposed \|\| options\.signal\?\.aborted \|\| currentPolicy\.readOnly \|\| epochChanged\) \{/,
    (hit) => `if (this._disposed || options.signal?.aborted || (${hit}, false) || epochChanged) {`),

  // M-49A-07: Break blueprint_side_left alignment mapping in ai-image-policy.js
  esm('M-49A-07', 'js/ai/ai-image-policy.js', 'MM-06',
    /blueprint_side_left must map to align=left|rotation\.y mismatch/,
    /return ATTACHMENT_ROLE_META\[role\]\?\.align \|\| 'view';/,
    (hit) => `return (${hit}, role === 'blueprint_side_left' ? 'right' : (ATTACHMENT_ROLE_META[role]?.align || 'view'));`),

  // M-49A-08: Disable material_swatch competing-skill priority in copilot-skills.js
  esm('M-49A-08', 'js/ai/copilot-skills.js', 'MM-04',
    /material_swatch must promote surface-pbr to #1/,
    /if \(onlyMaterialSwatch\) \{\n\s*add\('surface-pbr', 'image-role:material_swatch'\);/,
    (hit) => `if (onlyMaterialSwatch && (${hit}, false)) {\n    add('surface-pbr', 'image-role:material_swatch');`),

  // M-49A-09: Omit Reference Image Plane summary in scene-digest.js
  esm('M-49A-09', 'js/ai/scene-digest.js', 'MM-04',
    /scene digest must surface referencePlanes|Reference planes:/,
    /if \(object\.userData\?\.isImageObject\) \{/,
    (hit) => `if (object.userData?.isImageObject && (${hit}, false)) {`),

  // M-49A-10: Bypass image validation in bridge-stream-transport.js
  esm('M-49A-10', 'js/ai/bridge-stream-transport.js', 'MM-02',
    /Bridged transport must reject fake-MIME image before fetch/,
    /const imgValidation = validateChatMessageImages\(messages, \{ requireSignature: true \}\);\n\s*if \(!imgValidation\.ok\) \{/,
    (hit) => `const imgValidation = validateChatMessageImages(messages, { requireSignature: true });\n      if ((${hit}, false)) {`),

  // M-49A-11: Bypass image validation in raw _callProxyAPI
  esm('M-49A-11', 'js/ai/ai-copilot.js', 'MM-02',
    /Raw _callProxyAPI must reject fake-MIME image before fetch/,
    /const messages = this\._buildOpenAIMessages\(userPrompt, images\);\n\s*const imgCheck = validateChatMessageImages\(messages, \{ requireSignature: true \}\);\n\s*if \(!imgCheck\.ok\) \{/,
    (hit) => `const messages = this._buildOpenAIMessages(userPrompt, images);\n      const imgCheck = validateChatMessageImages(messages, { requireSignature: true });\n      if ((${hit}, false)) {`),

  // M-49A-12: Bypass failover vision guard in provider-config.js
  esm('M-49A-12', 'js/ai/provider-config.js', 'MM-05',
    /failover with images must NOT dispatch to non-vision secondary model/,
    /if \(Array\.isArray\(images\) && images\.length > 0 && !modelSupportsVision\(secondaryProvider, secondaryModel\)\) \{\n\s*return false;/,
    (hit) => `if (Array.isArray(images) && images.length > 0 && !modelSupportsVision(secondaryProvider, secondaryModel)) { (${hit}); /* allow non-vision failover */`),

  // M-49A-13: Re-introduce F07 bug in anthropic-adapter.js (accept image_url when part.type !== 'image_url')
  esm('M-49A-13', 'js/ai/anthropic-adapter.js', 'MM-01',
    /Edge anthropic malformed image_url part type must return 400/,
    /if \('image_url' in part && part\.type !== 'image_url'\) \{\n\s*return \{ error: 'Phần tử image_url phải có type="image_url"\.', code: 'E_INVALID_IMAGE_URL', status: 400 \};\n\s*\}\n\s*if \(part\.type === 'image_url'\) \{/,
    (hit) => `if (part.type === 'image_url' || (part.image_url && (${hit}, true))) {`),

  // M-49A-14: Bypass F01 in-flight clear invalidation on active image turns in ai-copilot.js
  esm('M-49A-14', 'js/ai/ai-copilot.js', 'MM-05',
    /F01: clearConversationOnly must immediately abort active image turn signal|F01: cleared in-flight image turn/,
    /clearConversationOnly\(\) \{\n\s*this\._conversationEpoch = \(this\._conversationEpoch \|\| 0\) \+ 1;\n\s*this\._cancelActiveBuildAnimation\(\);\n\s*if \(this\._activeTurnHasImages\) this\.stopGeneration\(\);/,
    (hit) => `clearConversationOnly() {\n    ${hit}; /* F01 bypass */`),
  esm('M-49A-15', 'js/ai/ai-copilot.js', 'MM-05',
    /Pass 2 must abort after clearConversationOnly/,
    /if \(activeTurn\) this\._activeTurnHasImages = true;/,
    (hit) => `if (activeTurn) { ${hit}; }`),
  esm('M-49A-16', 'js/ai/multimodal-intake.js', 'MM-03',
    /role conversion must block submit/,
    /s\.status === 'pending' \|\| s\.conversion/,
    (hit) => `s.status === 'pending' || (${hit}, false)`),
  esm('M-49A-17', 'js/core/scene-manager.js', 'MM-06',
    /Undo must restore prior selection/,
    /this\.sceneManager\.setSelection\(alive, this\.prevActive\);/,
    (hit) => `${hit}; this.sceneManager.setSelection(alive);`),
];

async function runSingleProbe(targetId, deps = {}) {
  const probe = createTrack49aProbes(deps).find((p) => p.id === targetId);
  assert.ok(probe, `Missing probe ${targetId}`);
  try {
    await withBoundedTimeout(probe.run(), 20_000, `${targetId} timed out`);
    return { status: 'PASS', detail: 'OK' };
  } catch (err) {
    const isAssert = err instanceof assert.AssertionError || err?.code === 'ERR_ASSERTION';
    return { status: isAssert ? 'FAIL' : 'ERROR', detail: err?.message || String(err) };
  }
}

try {
  console.log(`\n=== Track 4.9A Causal Mutation Gate (${MUTATIONS.length} mutants) ===`);
  for (const probeId of [...new Set(MUTATIONS.map((m) => m.targetProbe))]) {
    const clean = await runSingleProbe(probeId);
    assert.equal(clean.status, 'PASS', `Clean baseline ${probeId} failed: ${clean.detail}`);
  }
  console.log('  BASELINE  all targeted probes PASS');

  let killed = 0;
  for (const spec of MUTATIONS) {
    let hits = 0;
    const result = await withMutatedEsmCase(
      spec,
      async ({ deps, getActivationCount }) => {
        const r = await runSingleProbe(spec.targetProbe, deps);
        hits = getActivationCount();
        return r;
      },
      { mutatableSuffixes: MUTATABLE_SUFFIXES, loadDeps: (importMut) => loadDepsForProbe(spec.targetProbe, importMut) },
    );
    assert.ok(hits >= 1, `${spec.id}: mutant had 0 execution hits`);
    assert.equal(result.status, 'FAIL', `${spec.id}: expected causal FAIL, got ${result.status} (${result.detail})`);
    assert.ok(!/TypeError|ReferenceError|SyntaxError/.test(result.detail), `${spec.id}: crash is not valid kill: ${result.detail}`);
    assert.match(result.detail, spec.reason, `${spec.id}: FAIL reason mismatch: ${result.detail}`);
    killed += 1;
    console.log(`  KILLED    ${spec.id} [${spec.targetProbe}] hits=${hits} PASS -> FAIL | ${result.detail.replace(/\s+/g, ' ').slice(0, 110)}`);
  }

  assert.equal(killed, MUTATIONS.length, `Expected ${MUTATIONS.length}/${MUTATIONS.length} killed, got ${killed}`);
  console.log(`\nok   Track 4.9A causal mutation gate (${killed}/${MUTATIONS.length} killed)`);
} finally {
  disposeMutationLoader();
}

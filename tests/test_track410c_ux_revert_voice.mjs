/**
 * Track 4.10C — Core Suite Runner (Before/After UX, Safe Revert & Voice Read-only Hook).
 * Usage: node --import ./tests/three-resolve-hooks.mjs tests/test_track410c_ux_revert_voice.mjs
 */
import assert from 'node:assert/strict';
import { createSceneComparisonStore, estimateDecodedRgbaBytes } from '../js/ai/scene-comparison-store.js';
import { shouldRenderComparisonCard } from '../js/ai/scene-comparison-card.js';
import { runVoiceReadOnlyVerification } from '../js/ai/voice/voice-verification.js';
import { runBoundedSelfCorrection } from '../js/ai/scene-self-correction.js';
import { createRegistryToolExecutor } from '../js/ai/registry-tool-executor.js';
import { CopilotRuntime } from '../js/ai/copilot-runtime.js';
import { AICopilot } from '../js/ai/ai-copilot.js';
import { LiveVoiceCoordinator } from '../js/ai/voice/voice-coordinator.js';
import { VOICE_READONLY_SPECS, ALL_VOICE_SPECS } from '../js/ai/voice/voice-action-specs.js';
import { createAgent } from '../js/agent/agent-api.js';
import { createTrack410cProbes } from './track4/probes_track410c_core.mjs';

const probes = createTrack410cProbes({
  createSceneComparisonStore,
  estimateDecodedRgbaBytes,
  shouldRenderComparisonCard,
  runVoiceReadOnlyVerification,
  runBoundedSelfCorrection,
  createRegistryToolExecutor,
  CopilotRuntime,
  AICopilot,
  LiveVoiceCoordinator,
  VOICE_READONLY_SPECS,
  ALL_VOICE_SPECS,
  createAgent,
});

let passed = 0;
for (const probe of probes) {
  try {
    await probe.run();
    passed += 1;
    console.log(`  PASS  ${probe.id} — ${probe.name}`);
  } catch (err) {
    console.error(`  FAIL  ${probe.id} — ${probe.name}`);
    console.error(err?.stack || err);
  }
}

console.log(`\nTrack 4.10C Core Suite: ${passed}/${probes.length} PASS`);
assert.equal(passed, probes.length, 'All Track 4.10C probes must pass');

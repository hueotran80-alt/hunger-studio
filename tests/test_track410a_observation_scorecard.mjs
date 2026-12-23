/**
 * Track 4.10A — Multi-view Observation, Deterministic Scorecard & Ephemeral Vision Forwarding Suite.
 */
import assert from 'node:assert/strict';
import { createTrack410aProbes } from './track4/probes_track410a_core.mjs';
import {
  computeSceneQualityScorecard,
  formatScorecardForPrompt,
} from '../js/ai/scene-quality-scorecard.js';
import {
  analyzePanelPixels,
  mapReferenceRoleToView,
} from '../js/ai/scene-observation-capture.js';
import { createInspectTools } from '../js/agent/agent-inspect.js';
import {
  runToolLoop,
  installToolCalling,
  fitEphemeralVisionHistory,
} from '../js/ai/agent-tool-bridge.js';
import {
  stripImageDataFromObservation,
  extractForwardableObservationImage,
} from '../js/ai/agent-observation.js';
import { AICopilot } from '../js/ai/ai-copilot.js';

const probes = createTrack410aProbes({
  computeSceneQualityScorecard,
  formatScorecardForPrompt,
  analyzePanelPixels,
  mapReferenceRoleToView,
  createInspectTools,
  runToolLoop,
  installToolCalling,
  stripImageDataFromObservation,
  extractForwardableObservationImage,
  fitEphemeralVisionHistory,
  AICopilot,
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
    process.exitCode = 1;
  }
}

console.log(`\nTrack 4.10A Core Suite: ${passed}/${probes.length} PASS`);
assert.equal(passed, probes.length, 'All Track 4.10A probes must pass');

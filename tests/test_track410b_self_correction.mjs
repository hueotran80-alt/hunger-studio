/**
 * Track 4.10B — Bounded Self-Correction & Rollback Suite.
 */
import assert from 'node:assert/strict';
import { createTrack410bProbes } from './track4/probes_track410b_core.mjs';
import { computeSceneQualityScorecardSync } from '../js/ai/scene-quality-scorecard.js';
import {
  captureTargetIntegritySnapshot,
  extractFullCorrectionTargets,
  evaluateCorrectionDelta,
  isIntentionalFloatingPrompt,
} from '../js/ai/scene-correction-evaluator.js';
import {
  validateSelfCorrectionProposal,
  runBoundedSelfCorrection,
} from '../js/ai/scene-self-correction.js';
import { createRegistryToolExecutor } from '../js/ai/registry-tool-executor.js';
import { undoAgentTurnTrace } from '../js/ai/agent-orchestrator.js';
import { CopilotRuntime } from '../js/ai/copilot-runtime.js';
import { AICopilot } from '../js/ai/ai-copilot.js';

const probes = createTrack410bProbes({
  computeSceneQualityScorecardSync,
  captureTargetIntegritySnapshot,
  extractFullCorrectionTargets,
  evaluateCorrectionDelta,
  isIntentionalFloatingPrompt,
  validateSelfCorrectionProposal,
  runBoundedSelfCorrection,
  createRegistryToolExecutor,
  undoAgentTurnTrace,
  CopilotRuntime,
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

console.log(`\nTrack 4.10B Core Suite: ${passed}/${probes.length} PASS`);
assert.equal(passed, probes.length, 'All Track 4.10B probes must pass');

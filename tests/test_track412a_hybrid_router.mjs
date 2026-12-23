import assert from 'node:assert/strict';
import { createTrack412aProbes } from './track4/probes_track412a_core.mjs';
import {
  LOCAL_LOOPBACK_CSP_ORIGINS,
  resolveLoopbackPreset,
  validateLocalLoopbackUrl,
  isKnownCloudBackedModel,
  probeLocalCompanion,
  callLocalCompanionChat,
} from '../js/ai/local-loopback-adapter.js';
import { validateCustomEndpointUrl } from '../js/ai/provider-config.js';
import { AI_ROUTING_MODES, resolveRouteDecision, canFallbackLocalToCloud } from '../js/ai/hybrid-router.js';
import { commitCompletedTurn, buildOpenAIMessageList, createPendingUserTurn } from '../js/ai/conversation-turns.js';
import { executeAuthorizedAiFetch } from '../js/ai/ai-request-policy.js';
import { createBridgeStreamTransport } from '../js/ai/bridge-stream-transport.js';
import { installToolCalling, uninstallToolCalling } from '../js/ai/agent-tool-bridge.js';
import { LiveVoiceCoordinator } from '../js/ai/voice/voice-coordinator.js';
import { canCoordinatorShareImage, executeOneShotVoiceShare } from '../js/ai/voice/voice-image-share.js';
import { VoiceWakeCoordinator } from '../js/ai/voice-wake-router.js';
import { AICopilot } from '../js/ai/ai-copilot.js';

const probes = createTrack412aProbes({
  LOCAL_LOOPBACK_CSP_ORIGINS,
  resolveLoopbackPreset,
  validateLocalLoopbackUrl,
  isKnownCloudBackedModel,
  probeLocalCompanion,
  callLocalCompanionChat,
  validateCustomEndpointUrl,
  AI_ROUTING_MODES,
  resolveRouteDecision,
  canFallbackLocalToCloud,
  commitCompletedTurn,
  buildOpenAIMessageList,
  createPendingUserTurn,
  executeAuthorizedAiFetch,
  createBridgeStreamTransport,
  installToolCalling,
  uninstallToolCalling,
  LiveVoiceCoordinator,
  canCoordinatorShareImage,
  executeOneShotVoiceShare,
  VoiceWakeCoordinator,
  AICopilot,
});

let passed = 0;
for (const probe of probes) {
  await probe.run();
  console.log(`ok   [${probe.id}] ${probe.name}`);
  passed += 1;
}
assert.equal(passed, 14);
console.log(`\nALL ${passed}/${probes.length} TRACK 4.12A CORE PROBES PASSED`);

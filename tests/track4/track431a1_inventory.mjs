/**
 * Reference inventory and mode-coverage validator for Track 4.3.1A1 Conversation Turn Integrity.
 */
import assert from 'node:assert/strict';
import { validateTrack430Inventory } from './track430_harness.mjs';

const PHASE = '4.3.1A1';
const SUITE = 'turns';
const e = (id, category, requiredModes, baselineEvidence, classification = 'runtime') => Object.freeze({
  id,
  phase: PHASE,
  suite: SUITE,
  category,
  classification,
  expectRed: false,
  requiredModes: Object.freeze([...requiredModes]),
  baselineEvidence,
});

export const EXPECTED_TRACK431A1_INVENTORY = Object.freeze([
  e('DUP-TURN-01a', 'turn_integrity', ['raw', 'bridged'], 'REPRODUCED'),
  e('DUP-TURN-01b', 'history_serialization', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-02', 'repeated_prompt', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-03', 'prose_retry', ['raw', 'bridged'], 'REPRODUCED'),
  e('DUP-TURN-04a', 'multimodal_image', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-04b', 'image_only', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-05a', 'failure_invariance', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-05b', 'abort_invariance', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-05c', 'transport_empty', ['raw', 'bridged'], 'SOURCE VERIFIED'),
  e('DUP-TURN-05d', 'parsed_empty', ['raw', 'bridged'], 'SOURCE VERIFIED'),
  e('DUP-TURN-06a', 'context_window', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-06b', 'boundary_slice', ['unit'], 'NEW CONTRACT'),
  e('DUP-TURN-07', 'voice_wake_routing', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-08a', 'provider_failover', ['raw'], 'PROJECTED'),
  e('DUP-TURN-08b', 'auto_repair', ['raw'], 'PROJECTED'),
  e('DUP-TURN-08c', 'vision_qa_pass2', ['raw'], 'PROJECTED'),
  e('DUP-TURN-08d1', 'vision_qa_http_fail', ['raw'], 'PROJECTED'),
  e('DUP-TURN-08d2', 'vision_qa_prose_only', ['raw'], 'PROJECTED'),
  e('DUP-TURN-08d3', 'vision_qa_exec_fail', ['raw'], 'PROJECTED'),
  e('DUP-TURN-08e', 'bridged_tool_loop', ['bridged'], 'PROJECTED'),
  e('DUP-TURN-08f', 'tool_commit_evidence', ['bridged'], 'REPRODUCED'),
  e('DUP-TURN-09a', 'local3d_generated_only', ['raw', 'bridged'], 'REPRODUCED'),
  e('DUP-TURN-09b', 'local3d_executed', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-09c', 'local3d_exec_failed', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-09d', 'local3d_aborted', ['raw', 'bridged'], 'REPRODUCED'),
  e('DUP-TURN-09e1', 'exec_blocked', ['raw'], 'NEW CONTRACT'),
  e('DUP-TURN-09e2', 'repair_failed', ['raw'], 'NEW CONTRACT'),
  e('DUP-TURN-09f', 'stem_local_fallback', ['raw', 'bridged'], 'PROJECTED'),
  e('DUP-TURN-09g', 'consumer_outcome', ['unit'], 'REPRODUCED'),
  e('DUP-TURN-10a', 'reset_clear_conversation', ['raw', 'bridged'], 'REPRODUCED'),
  e('DUP-TURN-10b', 'reset_clear_scene', ['raw', 'bridged'], 'REPRODUCED'),
  e('DUP-TURN-10c', 'double_commit_guard', ['unit'], 'NEW CONTRACT'),
]);

export const EXPECTED_TRACK431A1_COUNTS = Object.freeze({
  subcaseIds: 32,
  dualHttpIds: 19,
  rawOnlyIds: 8,
  bridgedOnlyIds: 2,
  unitIds: 3,
  httpModeExecutions: 48,
  unitExecutions: 3,
  requiredModeExecutions: 51,
});

export function summarizeInventoryCounts(inventory = EXPECTED_TRACK431A1_INVENTORY) {
  let dualHttpIds = 0;
  let rawOnlyIds = 0;
  let bridgedOnlyIds = 0;
  let unitIds = 0;
  let httpModeExecutions = 0;
  let unitExecutions = 0;
  for (const item of inventory) {
    const modes = item.requiredModes || [];
    if (modes.length === 2 && modes.includes('raw') && modes.includes('bridged')) {
      dualHttpIds += 1;
      httpModeExecutions += 2;
    } else if (modes.length === 1 && modes[0] === 'raw') {
      rawOnlyIds += 1;
      httpModeExecutions += 1;
    } else if (modes.length === 1 && modes[0] === 'bridged') {
      bridgedOnlyIds += 1;
      httpModeExecutions += 1;
    } else if (modes.length === 1 && modes[0] === 'unit') {
      unitIds += 1;
      unitExecutions += 1;
    } else {
      throw new Error(`Unsupported requiredModes for ${item.id}: ${JSON.stringify(modes)}`);
    }
  }
  return {
    subcaseIds: inventory.length,
    dualHttpIds,
    rawOnlyIds,
    bridgedOnlyIds,
    unitIds,
    httpModeExecutions,
    unitExecutions,
    requiredModeExecutions: httpModeExecutions + unitExecutions,
  };
}

assert.deepEqual(
  summarizeInventoryCounts(EXPECTED_TRACK431A1_INVENTORY),
  EXPECTED_TRACK431A1_COUNTS,
  'Track 4.3.1A1 inventory count mismatch',
);

export function assertRequiredModesExecuted(entry, executedModes) {
  assert.ok(entry && Array.isArray(entry.requiredModes), 'Missing requiredModes metadata');
  assert.ok(Array.isArray(executedModes), `executedModes must be an array for ${entry.id}`);
  for (const mode of entry.requiredModes) {
    assert.ok(
      executedModes.includes(mode),
      `Missing required mode "${mode}" for ${entry.id} (executed=${JSON.stringify(executedModes)})`,
    );
  }
  assert.equal(
    executedModes.length,
    entry.requiredModes.length,
    `Executed mode count mismatch for ${entry.id}: expected ${JSON.stringify(entry.requiredModes)}, got ${JSON.stringify(executedModes)}`,
  );
}

export function validateTrack431a1Inventory({ probes, expectedInventory = EXPECTED_TRACK431A1_INVENTORY }) {
  validateTrack430Inventory({ suite: SUITE, probes, expectedInventory });
  const actualById = new Map(probes.map((p) => [p.id, p]));
  for (const expected of expectedInventory) {
    const actual = actualById.get(expected.id);
    assert.deepEqual(
      actual?.requiredModes,
      expected.requiredModes,
      `Inventory metadata drift for ${expected.id}.requiredModes: expected ${JSON.stringify(expected.requiredModes)}, got ${JSON.stringify(actual?.requiredModes)}`,
    );
  }
}

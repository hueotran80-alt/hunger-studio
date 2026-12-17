/**
 * Track 4.3.1C Native Anthropic Adapter & Local/Edge/Bridged SSE Parity — Canonical Inventory.
 * Bidirectional ID x mode verification: rejects missing, extra, duplicate, or skipped modes.
 */
import assert from 'node:assert/strict';

export const EXPECTED_TRACK431C_INVENTORY = Object.freeze([
  { id: 'ANT-01', phase: '4.3.1C', modes: ['local_py', 'edge_cf', 'raw'] },
  { id: 'ANT-02', phase: '4.3.1C', modes: ['local_py', 'edge_cf'] },
  { id: 'ANT-03', phase: '4.3.1C', modes: ['local_py', 'edge_cf', 'unit', 'raw'] },
  { id: 'ANT-04', phase: '4.3.1C', modes: ['unit', 'raw'] },
  { id: 'ANT-05', phase: '4.3.1C', modes: ['local_py', 'edge_cf', 'raw'] },
  { id: 'ANT-06', phase: '4.3.1C', modes: ['local_py', 'edge_cf'] },
  { id: 'ANT-07', phase: '4.3.1C', modes: ['bridged', 'raw'] },
  { id: 'ANT-08', phase: '4.3.1C', modes: ['bridged'] },
  { id: 'ANT-09', phase: '4.3.1C', modes: ['bridged'] },
  { id: 'ANT-10', phase: '4.3.1C', modes: ['bridged'] },
  { id: 'ANT-11', phase: '4.3.1C', modes: ['bridged'] },
  { id: 'ANT-12', phase: '4.3.1C', modes: ['ui'] },
  { id: 'ANT-13', phase: '4.3.1C', modes: ['local_py', 'edge_cf'] },
  { id: 'ANT-14', phase: '4.3.1C', modes: ['unit', 'local_py', 'edge_cf', 'raw', 'bridged'] },
  { id: 'ANT-15', phase: '4.3.1C', modes: ['bridged'] },
  { id: 'ANT-16', phase: '4.3.1C', modes: ['bridged'] },
]);

export const EXPECTED_TRACK431C_ID_COUNT = EXPECTED_TRACK431C_INVENTORY.length;
export const EXPECTED_TRACK431C_MODE_COUNTS = Object.freeze(
  EXPECTED_TRACK431C_INVENTORY.reduce((acc, item) => {
    for (const m of item.modes) acc[m] = (acc[m] || 0) + 1;
    acc.total += item.modes.length;
    return acc;
  }, { unit: 0, raw: 0, bridged: 0, local_py: 0, edge_cf: 0, ui: 0, total: 0 }),
);

export function assertExactModesExecuted(probeId, expectedModes, executedModes) {
  assert.ok(Array.isArray(executedModes), `${probeId}: executedModes must be an array`);
  const sortedActual = [...executedModes].sort();
  const sortedExpected = [...expectedModes].sort();
  assert.equal(
    new Set(executedModes).size,
    executedModes.length,
    `${probeId}: duplicate mode execution detected (${executedModes.join(', ')})`,
  );
  assert.deepEqual(
    sortedActual,
    sortedExpected,
    `${probeId}: executedModes mismatch — actual=[${sortedActual.join(', ')}] expected=[${sortedExpected.join(', ')}]`,
  );
}

export function validateTrack431cInventory(probes, { modeMap = null, selectedIds = null } = {}) {
  const expectedList = selectedIds
    ? EXPECTED_TRACK431C_INVENTORY.filter((entry) => selectedIds.includes(entry.id))
    : EXPECTED_TRACK431C_INVENTORY;
  const actualIds = probes.map((p) => p.id);
  assert.equal(new Set(actualIds).size, actualIds.length, 'Duplicate probe ID in Track 4.3.1C suite');
  assert.deepEqual(
    [...actualIds].sort(),
    expectedList.map((e) => e.id).sort(),
    'Track 4.3.1C probe inventory mismatch (missing or extra probe ID)',
  );
  let totalModes = 0;
  const counts = { unit: 0, raw: 0, bridged: 0, local_py: 0, edge_cf: 0, ui: 0 };
  for (const exp of expectedList) {
    const probe = probes.find((p) => p.id === exp.id);
    assert.equal(probe.phase, exp.phase, `${exp.id}: wrong phase ${probe.phase}`);
    if (modeMap) {
      const actualModes = modeMap.get(exp.id);
      assert.ok(Array.isArray(actualModes), `${exp.id}: missing actual executedModes record`);
      assertExactModesExecuted(exp.id, exp.modes, actualModes);
      for (const m of actualModes) {
        counts[m] = (counts[m] || 0) + 1;
        totalModes += 1;
      }
    }
  }
  return { idCount: expectedList.length, totalModes, counts };
}

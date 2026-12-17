/**
 * Track 4.3.1B SSE Framing, Error & Completion Integrity — Canonical Inventory.
 * Bidirectional ID x mode verification: rejects missing, extra, duplicate, or skipped modes.
 */
import assert from 'node:assert/strict';

export const EXPECTED_TRACK431B_INVENTORY = Object.freeze([
  { id: 'SSE-B-01', phase: '4.3.1B', modes: ['unit', 'local_py', 'edge_cf'] },
  { id: 'SSE-B-02', phase: '4.3.1B', modes: ['unit', 'local_py', 'edge_cf'] },
  { id: 'SSE-B-03', phase: '4.3.1B', modes: ['unit'] },
  { id: 'SSE-B-04', phase: '4.3.1B', modes: ['unit'] },
  { id: 'SSE-B-05', phase: '4.3.1B', modes: ['unit'] },
  { id: 'SSE-B-06', phase: '4.3.1B', modes: ['unit'] },
  { id: 'SSE-B-07', phase: '4.3.1B', modes: ['raw'] },
  { id: 'SSE-B-08', phase: '4.3.1B', modes: ['raw'] },
  { id: 'SSE-B-09', phase: '4.3.1B', modes: ['raw'] },
  { id: 'SSE-B-10', phase: '4.3.1B', modes: ['raw'] },
  { id: 'SSE-B-11', phase: '4.3.1B', modes: ['raw'] },
  { id: 'SSE-B-12', phase: '4.3.1B', modes: ['raw'] },
]);

export const EXPECTED_TRACK431B_ID_COUNT = EXPECTED_TRACK431B_INVENTORY.length;
export const EXPECTED_TRACK431B_MODE_COUNTS = Object.freeze(
  EXPECTED_TRACK431B_INVENTORY.reduce((acc, item) => {
    for (const m of item.modes) acc[m] = (acc[m] || 0) + 1;
    acc.total += item.modes.length;
    return acc;
  }, { unit: 0, raw: 0, local_py: 0, edge_cf: 0, total: 0 }),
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

export function validateTrack431bInventory(probes, { modeMap = null, selectedIds = null } = {}) {
  const expectedList = selectedIds
    ? EXPECTED_TRACK431B_INVENTORY.filter((entry) => selectedIds.includes(entry.id))
    : EXPECTED_TRACK431B_INVENTORY;
  const actualIds = probes.map((p) => p.id);
  assert.equal(new Set(actualIds).size, actualIds.length, 'Duplicate probe ID in Track 4.3.1B suite');
  assert.deepEqual(
    [...actualIds].sort(),
    expectedList.map((e) => e.id).sort(),
    'Track 4.3.1B probe inventory mismatch (missing or extra probe ID)',
  );
  let totalModes = 0;
  const counts = { unit: 0, raw: 0, local_py: 0, edge_cf: 0 };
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

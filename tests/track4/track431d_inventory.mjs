/**
 * Track 4.3.1D Turn-Epoch, Abort & Concurrency — Canonical Inventory.
 * Bidirectional ID x mode verification: rejects missing, extra, duplicate, or skipped modes.
 */
import assert from 'node:assert/strict';

export const EXPECTED_TRACK431D_INVENTORY = Object.freeze([
  { id: 'CONC-D-01', phase: '4.3.1D', modes: ['raw', 'bridged'] },
  { id: 'CONC-D-02a', phase: '4.3.1D', modes: ['raw', 'bridged'] },
  { id: 'CONC-D-02b', phase: '4.3.1D', modes: ['raw', 'bridged'] },
  { id: 'CONC-D-03', phase: '4.3.1D', modes: ['raw', 'bridged'] },
  { id: 'CONC-D-04a', phase: '4.3.1D', modes: ['raw', 'bridged'] },
  { id: 'CONC-D-04b', phase: '4.3.1D', modes: ['unit'] },
  { id: 'CONC-D-05a', phase: '4.3.1D', modes: ['runtime'] },
  { id: 'CONC-D-05b', phase: '4.3.1D', modes: ['runtime'] },
  { id: 'CONC-D-05c', phase: '4.3.1D', modes: ['runtime'] },
  { id: 'CONC-D-05d', phase: '4.3.1D', modes: ['runtime'] },
  { id: 'CONC-D-05e', phase: '4.3.1D', modes: ['runtime'] },
  { id: 'CONC-D-06a', phase: '4.3.1D', modes: ['bridged'] },
  { id: 'CONC-D-06b', phase: '4.3.1D', modes: ['unit'] },
  { id: 'CONC-D-06c', phase: '4.3.1D', modes: ['unit'] },
  { id: 'CONC-D-06d', phase: '4.3.1D', modes: ['unit'] },
  { id: 'CONC-D-07a', phase: '4.3.1D', modes: ['raw'] },
  { id: 'CONC-D-07b', phase: '4.3.1D', modes: ['raw'] },
  { id: 'CONC-D-08', phase: '4.3.1D', modes: ['unit', 'ui'] },
]);

export const EXPECTED_TRACK431D_ID_COUNT = EXPECTED_TRACK431D_INVENTORY.length;
export const EXPECTED_TRACK431D_MODE_COUNTS = Object.freeze(
  EXPECTED_TRACK431D_INVENTORY.reduce((acc, item) => {
    for (const m of item.modes) acc[m] = (acc[m] || 0) + 1;
    acc.total += item.modes.length;
    return acc;
  }, { unit: 0, raw: 0, bridged: 0, runtime: 0, ui: 0, total: 0 }),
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

export function validateTrack431dInventory(probes, { modeMap = null, selectedIds = null } = {}) {
  const expectedList = selectedIds
    ? EXPECTED_TRACK431D_INVENTORY.filter((entry) => selectedIds.includes(entry.id))
    : EXPECTED_TRACK431D_INVENTORY;
  const actualIds = probes.map((p) => p.id);
  assert.equal(new Set(actualIds).size, actualIds.length, 'Duplicate probe ID in Track 4.3.1D suite');
  assert.deepEqual(
    [...actualIds].sort(),
    expectedList.map((e) => e.id).sort(),
    'Track 4.3.1D probe inventory mismatch (missing or extra probe ID)',
  );
  let totalModes = 0;
  const counts = { unit: 0, raw: 0, bridged: 0, runtime: 0, ui: 0 };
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

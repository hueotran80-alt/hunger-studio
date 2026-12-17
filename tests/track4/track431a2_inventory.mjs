/**
 * Track 4.3.1A2 Provider Configuration & Legacy Proxy Removal — Canonical Inventory.
 * Bidirectional ID x mode verification: rejects missing, extra, duplicate, or skipped modes.
 */
import assert from 'node:assert/strict';

export const EXPECTED_TRACK431A2_INVENTORY = Object.freeze([
  { id: 'PRV-CFG-01', phase: '4.3.1A2', modes: ['raw', 'bridged'] },
  { id: 'PRV-CFG-02', phase: '4.3.1A2', modes: ['raw', 'bridged'] },
  { id: 'PRV-CFG-03', phase: '4.3.1A2', modes: ['raw', 'bridged'] },
  { id: 'PRV-CFG-04', phase: '4.3.1A2', modes: ['bridged'] },
  { id: 'PRV-CFG-05', phase: '4.3.1A2', modes: ['raw', 'bridged'] },
  { id: 'PRV-CFG-06', phase: '4.3.1A2', modes: ['ui'] },
  { id: 'PRV-CFG-07', phase: '4.3.1A2', modes: ['ui', 'raw', 'bridged'] },
  { id: 'PRV-CFG-08', phase: '4.3.1A2', modes: ['unit', 'raw'] },
  { id: 'PRV-CFG-09', phase: '4.3.1A2', modes: ['local_py', 'edge_cf'] },
  { id: 'PRV-CFG-10', phase: '4.3.1A2', modes: ['local_py', 'edge_cf'] },
  { id: 'PRV-CFG-11', phase: '4.3.1A2', modes: ['local_py', 'edge_cf'] },
  { id: 'PRV-CFG-12', phase: '4.3.1A2', modes: ['raw', 'bridged', 'local_py', 'edge_cf'] },
  { id: 'PRV-CFG-13', phase: '4.3.1A2', modes: ['raw', 'bridged', 'local_py', 'edge_cf'] },
  { id: 'PRV-CFG-14', phase: '4.3.1A2', modes: ['raw', 'bridged'] },
  { id: 'PRV-CFG-15', phase: '4.3.1A2', modes: ['raw', 'bridged', 'local_py', 'edge_cf'] },
  { id: 'PRV-CFG-16', phase: '4.3.1A2', modes: ['local_py', 'edge_cf'] },
  { id: 'PRV-CFG-17', phase: '4.3.1A2', modes: ['raw', 'bridged'] },
  { id: 'PRV-CFG-18', phase: '4.3.1A2', modes: ['edge_cf'] },
  { id: 'PRV-CFG-19', phase: '4.3.1A2', modes: ['local_py', 'edge_cf'] },
  { id: 'PRV-CFG-20', phase: '4.3.1A2', modes: ['unit'] },
  { id: 'PRV-CFG-21', phase: '4.3.1A2', modes: ['raw', 'bridged', 'local_py', 'edge_cf'] },
  { id: 'PRV-CFG-22', phase: '4.3.1A2', modes: ['ui', 'raw', 'bridged', 'local_py', 'edge_cf'] },
  { id: 'PRV-CFG-23', phase: '4.3.1A2', modes: ['raw', 'bridged'] },
  { id: 'PRV-CFG-24', phase: '4.3.1A2', modes: ['local_py', 'edge_cf'] },
  { id: 'PRV-CFG-25', phase: '4.3.1A2', modes: ['raw', 'bridged', 'local_py', 'edge_cf'] },
  { id: 'PRV-CFG-26', phase: '4.3.1A2', modes: ['raw', 'bridged'] },
  { id: 'PRV-CFG-27', phase: '4.3.1A2', modes: ['local_py', 'edge_cf'] },
  { id: 'PRV-CFG-28', phase: '4.3.1A2', modes: ['raw', 'bridged', 'local_py', 'edge_cf'] },
  { id: 'PRV-CFG-29', phase: '4.3.1A2', modes: ['raw', 'bridged', 'ui'] },
  { id: 'PRV-CFG-30', phase: '4.3.1A2', modes: ['local_py', 'edge_cf'] },
  { id: 'PRV-CFG-31', phase: '4.3.1A2', modes: ['raw', 'bridged', 'local_py', 'edge_cf', 'unit'] },
]);

export const EXPECTED_TRACK431A2_ID_COUNT = EXPECTED_TRACK431A2_INVENTORY.length;
export const EXPECTED_TRACK431A2_MODE_COUNTS = Object.freeze(
  EXPECTED_TRACK431A2_INVENTORY.reduce((acc, item) => {
    for (const m of item.modes) acc[m] = (acc[m] || 0) + 1;
    acc.total += item.modes.length;
    return acc;
  }, { raw: 0, bridged: 0, ui: 0, local_py: 0, edge_cf: 0, unit: 0, total: 0 }),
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

export function validateTrack431a2Inventory(probes, { modeMap = null, selectedIds = null } = {}) {
  const expectedList = selectedIds
    ? EXPECTED_TRACK431A2_INVENTORY.filter((entry) => selectedIds.includes(entry.id))
    : EXPECTED_TRACK431A2_INVENTORY;
  const actualIds = probes.map((p) => p.id);
  assert.equal(new Set(actualIds).size, actualIds.length, 'Duplicate probe ID in Track 4.3.1A2 suite');
  assert.deepEqual(
    [...actualIds].sort(),
    expectedList.map((e) => e.id).sort(),
    'Track 4.3.1A2 probe inventory mismatch (missing or extra probe ID)',
  );
  let totalModes = 0;
  const counts = { raw: 0, bridged: 0, ui: 0, local_py: 0, edge_cf: 0, unit: 0 };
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

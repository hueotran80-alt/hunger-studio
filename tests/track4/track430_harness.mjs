/**
 * Local Track 4.3.0.1 Harness Helpers (keeps tests/track4/probe_runner.mjs untouched).
 * Provides structured ProbeAssertionError matchers, strict HTTP/external-fetch guards,
 * deterministic settlement checks, and independent full-inventory validation.
 */
import assert from 'node:assert/strict';
import { defineProbe, ProbeAssertionError, parseCliArgs } from './probe_runner.mjs';

export class FixtureContractError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FixtureContractError';
  }
}

export class UnexpectedExternalFetchError extends Error {
  constructor(url) {
    super(`Unexpected outbound fetch blocked by harness: ${url}`);
    this.name = 'UnexpectedExternalFetchError';
    this.url = url;
  }
}

export function defineTrack430Probe(spec) {
  for (const key of ['id', 'phase', 'suite', 'category', 'classification']) {
    if (typeof spec?.[key] !== 'string' || !spec[key]) {
      throw new FixtureContractError(`defineTrack430Probe missing required string field "${key}"`);
    }
  }
  if (typeof spec.expectRed !== 'boolean') {
    throw new FixtureContractError(`defineTrack430Probe(${spec.id}) requires boolean expectRed`);
  }
  if (spec.expectRed && typeof spec.expectedFailureMatch !== 'function') {
    throw new FixtureContractError(`Missing strict matcher for ${spec.id}`);
  }
  return defineProbe(spec);
}

/**
 * Constructs ProbeAssertionError matching node:assert AssertionError single-options contract,
 * then attaches structured metadata on err.details for strict expectedFailureMatch verification.
 */
export function createCharacterizedFailure({
  probeId,
  kind,
  message,
  actual,
  expected,
  operator = 'characterized',
  details = {},
}) {
  if (!probeId || !kind || !message) {
    throw new FixtureContractError('createCharacterizedFailure requires probeId, kind, and message');
  }
  const err = new ProbeAssertionError({
    message,
    actual,
    expected,
    operator,
  });
  err.details = Object.freeze({
    ...details,
    probeId,
    kind,
    actual,
    expected,
  });
  return err;
}

/**
 * Returns a strict expectedFailureMatch function. Rejects plain Error, TypeError,
 * regular assert.AssertionError (even with identical message text), wrong probeId/kind, or failed predicate.
 */
export function strictExpectedMatch(probeId, kind, predicate = null) {
  return (err) => {
    if (!(err instanceof ProbeAssertionError)) return false;
    const d = err.details;
    if (!d || typeof d !== 'object') return false;
    if (d.probeId !== probeId || d.kind !== kind) return false;
    if (typeof predicate === 'function') {
      return Boolean(predicate(d, err));
    }
    return true;
  };
}

export function assertDispatchedLoopback(srv, expectedPath = '/api/ai/chat') {
  assert.ok(srv && Array.isArray(srv.requests), 'Expected active loopback server handle');
  assert.ok(srv.requests.length >= 1, `Expected HTTP request dispatched to ${expectedPath}, got 0 requests`);
  const first = srv.requests[0];
  assert.equal(first.method, 'POST', `Expected POST to ${expectedPath}, got ${first.method}`);
  assert.ok(
    new URL(first.url, srv.baseUrl).pathname === expectedPath,
    `Expected URL to include ${expectedPath}, got "${first.url}"`,
  );
  assert.ok(Array.isArray(first.body?.messages) && first.body.messages.length, 'Missing chat messages');
  return first;
}

export async function withNoExternalNetworkFetch(allowedPrefix, fn) {
  const origFetch = globalThis.fetch;
  let blockedAttemptCount = 0;
  globalThis.fetch = (url, init) => {
    const raw = String(url);
    const allowedRelative = raw.startsWith('/');
    const allowedLoopback = typeof allowedPrefix === 'string' && allowedPrefix.length > 0 && raw.startsWith(allowedPrefix);
    if (!allowedRelative && !allowedLoopback) {
      blockedAttemptCount += 1;
      throw new UnexpectedExternalFetchError(raw);
    }
    if (typeof origFetch !== 'function') {
      throw new Error('Original globalThis.fetch unavailable');
    }
    return origFetch(url, init);
  };
  try {
    return await fn({ getBlockedAttemptCount: () => blockedAttemptCount });
  } finally {
    globalThis.fetch = origFetch;
  }
}

export async function withBoundedTimeout(promise, timeoutMs, timeoutMessage) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(timeoutMessage || `Operation exceeded bounded watchdog (${timeoutMs}ms)`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function settleAndAssertClean(
  tasks,
  { timeoutMs = 1500, allowAbort = false, validateFulfilled = null } = {},
) {
  const list = Array.isArray(tasks) ? tasks : [tasks];
  const settled = await withBoundedTimeout(
    Promise.allSettled(list),
    timeoutMs,
    `settleAndAssertClean timed out after ${timeoutMs}ms waiting for ${list.length} task(s)`,
  );
  for (let i = 0; i < settled.length; i += 1) {
    const entry = settled[i];
    if (entry.status === 'rejected') {
      if (allowAbort && entry.reason?.name === 'AbortError') continue;
      throw entry.reason instanceof Error
        ? entry.reason
        : new Error(`Unexpected settled rejection at index ${i}: ${String(entry.reason)}`);
    }
    if (typeof validateFulfilled === 'function') {
      validateFulfilled(i, entry.value);
    }
  }
  return settled;
}

export function validateTrack430Inventory({ suite, probes, expectedInventory }) {
  assert.ok(expectedInventory.length > 0, 'Empty reference inventory');
  assert.equal(new Set(expectedInventory.map(e => e.id)).size, expectedInventory.length, 'Duplicate reference ID');
  const seenIds = new Set();
  const actualById = new Map();
  for (const probe of probes) {
    if (seenIds.has(probe.id)) {
      throw new Error(`Duplicate inventory ID in suite "${suite}": ${probe.id}`);
    }
    seenIds.add(probe.id);
    actualById.set(probe.id, probe);
  }

  const expectedById = new Map(expectedInventory.map((e) => [e.id, e]));
  for (const expected of expectedInventory) {
    const actual = actualById.get(expected.id);
    if (!actual) {
      throw new Error(`Missing expected inventory ID in suite "${suite}": ${expected.id}`);
    }
    if (expected.expectRed && typeof actual.expectedFailureMatch !== 'function') {
      throw new FixtureContractError(`Missing strict matcher for ${actual.id}`);
    }
    for (const field of ['id', 'phase', 'suite', 'category', 'classification', 'expectRed']) {
      if (actual[field] !== expected[field]) {
        throw new Error(
          `Inventory metadata drift for ${expected.id}.${field}: expected ${JSON.stringify(expected[field])}, got ${JSON.stringify(actual[field])}`,
        );
      }
    }
  }

  for (const id of actualById.keys()) {
    if (!expectedById.has(id)) {
      throw new Error(`Unexpected inventory ID in suite "${suite}": ${id}`);
    }
  }
  return true;
}

export function validateCliFilterExpectation({ suite, cli, report, expectedInventory }) {
  const expectedFiltered = expectedInventory.filter((entry) => {
    if (cli.phase && String(entry.phase) !== String(cli.phase)) return false;
    if (cli.probe && entry.id !== cli.probe && !entry.id.startsWith(cli.probe)) return false;
    return true;
  });

  if (expectedFiltered.length === 0) {
    assert.equal(report.total, 0, `Invalid filter in "${suite}" should execute 0 probes`);
    assert.notEqual(report.exitCode, 0, `Invalid filter in "${suite}" must produce non-zero exitCode`);
    return { expectedFiltered };
  }

  const executedIds = report.results.map((r) => r.id);
  const expectedIds = expectedFiltered.map((e) => e.id);
  assert.equal(
    report.total,
    expectedIds.length,
    `Filter mismatch in "${suite}": expected ${expectedIds.length} probes, ran ${report.total}`,
  );
  assert.deepEqual(executedIds, expectedIds, `Executed probe IDs drifted for suite "${suite}"`);
  return { expectedFiltered };
}

export function formatClassificationSummary(report, inventoryEntries) {
  const byId = new Map(inventoryEntries.map((e) => [e.id, e]));
  const buckets = {
    runtime: { PASS: 0, EXPECTED_RED: 0, OTHER: 0 },
    'characterization-only': { PASS: 0, EXPECTED_RED: 0, OTHER: 0 },
    preventive: { PASS: 0, EXPECTED_RED: 0, OTHER: 0 },
    static: { PASS: 0, EXPECTED_RED: 0, OTHER: 0 },
  };
  for (const res of report.results) {
    const cls = byId.get(res.id)?.classification || 'characterization-only';
    const b = buckets[cls] || (buckets[cls] = { PASS: 0, EXPECTED_RED: 0, OTHER: 0 });
    if (res.status === 'PASS') b.PASS += 1;
    else if (res.status === 'EXPECTED_RED') b.EXPECTED_RED += 1;
    else b.OTHER += 1;
  }
  return Object.entries(buckets)
    .map(([cls, c]) => `${cls}: PASS=${c.PASS}, EXPECTED_RED=${c.EXPECTED_RED}, OTHER=${c.OTHER}`)
    .join(' | ');
}

// Shared parseCliArgs silently ignores space-separated filters and unknown flags.
export function parseTrack430Cli(args) {
  const seen = new Set();
  for (const arg of args) {
    assert.match(arg, /^--(?:(?:phase|probe|mode)=\S+|verify|baseline|json)$/, 'Invalid Track 4.3.0 option');
    const key = ['--verify', '--baseline'].includes(arg) ? '--mode' : arg.split('=')[0];
    assert.ok(!seen.has(key), `Duplicate option ${key}`);
    seen.add(key);
  }
  return parseCliArgs(args);
}

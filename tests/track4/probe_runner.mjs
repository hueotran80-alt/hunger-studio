/**
 * Strict Track 4 Harness² probe runner.
 * Distinguishes EXPECTED_RED, PASS, UNEXPECTED_PASS, FAIL, and ERROR.
 */
import assert from 'node:assert/strict';

export class ProbeAssertionError extends assert.AssertionError {
  constructor(options) {
    super(options);
    this.name = 'ProbeAssertionError';
  }
}

export function defineProbe(spec) {
  if (!spec || typeof spec.id !== 'string' || typeof spec.run !== 'function') {
    throw new TypeError('defineProbe requires { id, phase, run }');
  }
  return Object.freeze({
    expectRed: true,
    category: 'bug',
    ...spec,
  });
}

export function parseCliArgs(argv = []) {
  const opts = { mode: 'baseline', phase: null, probe: null, json: false };
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) opts.mode = arg.slice(7).trim();
    else if (arg === '--verify') opts.mode = 'verify';
    else if (arg === '--baseline') opts.mode = 'baseline';
    else if (arg.startsWith('--phase=')) opts.phase = arg.slice(8).trim();
    else if (arg.startsWith('--probe=')) opts.probe = arg.slice(8).trim();
    else if (arg === '--json') opts.json = true;
  }
  if (opts.mode !== 'baseline' && opts.mode !== 'verify') {
    throw new RangeError(`Unsupported mode "${opts.mode}". Expected baseline or verify.`);
  }
  return opts;
}

function isAssertionFailure(err) {
  return Boolean(err && (err.code === 'ERR_ASSERTION' || err instanceof assert.AssertionError || err instanceof ProbeAssertionError));
}

function matchesExpectedFailure(err, expectedFailureMatch) {
  if (!expectedFailureMatch) return true;
  const text = `${err?.message || ''}\n${err?.stack || ''}`;
  if (expectedFailureMatch instanceof RegExp) return expectedFailureMatch.test(text);
  if (typeof expectedFailureMatch === 'function') return Boolean(expectedFailureMatch(err, text));
  if (typeof expectedFailureMatch === 'string') return text.includes(expectedFailureMatch);
  return false;
}

/**
 * Evaluates probes strictly without masking TypeError/import/HTTP crashes as EXPECTED_RED.
 * @returns {Promise<{mode:string, total:number, counts:object, results:Array, exitCode:number}>}
 */
export async function runProbes(probes, opts = {}) {
  const mode = opts.mode || 'baseline';
  const filtered = probes.filter((p) => {
    if (opts.phase && String(p.phase) !== String(opts.phase)) return false;
    if (opts.probe && p.id !== opts.probe && !p.id.startsWith(opts.probe)) return false;
    return true;
  });

  if (filtered.length === 0) {
    return {
      mode,
      total: 0,
      counts: { PASS: 0, EXPECTED_RED: 0, UNEXPECTED_PASS: 0, FAIL: 0, ERROR: 0 },
      results: [],
      exitCode: 2,
    };
  }

  const results = [];
  const counts = { PASS: 0, EXPECTED_RED: 0, UNEXPECTED_PASS: 0, FAIL: 0, ERROR: 0 };

  for (const probe of filtered) {
    const start = performance.now();
    let status = 'ERROR';
    let detail = '';
    try {
      await probe.run();
      if (mode === 'baseline' && probe.expectRed) {
        status = 'UNEXPECTED_PASS';
        detail = 'Invariant unexpectedly passed on baseline';
      } else {
        status = 'PASS';
        detail = 'OK';
      }
    } catch (err) {
      const firstLine = String(err?.message || err).split('\n')[0];
      if (!isAssertionFailure(err)) {
        status = 'ERROR';
        detail = `${err?.name || 'Error'}: ${firstLine}`;
      } else if (mode === 'baseline' && probe.expectRed) {
        if (matchesExpectedFailure(err, probe.expectedFailureMatch)) {
          status = 'EXPECTED_RED';
          detail = firstLine;
        } else {
          status = 'ERROR';
          detail = `Assertion failed for unexpected reason: ${firstLine}`;
        }
      } else {
        status = 'FAIL';
        detail = firstLine;
      }
    }
    counts[status] += 1;
    results.push({
      id: probe.id,
      phase: probe.phase,
      category: probe.category,
      expectRed: Boolean(probe.expectRed),
      status,
      detail,
      elapsedMs: Math.round(performance.now() - start),
    });
  }

  const exitCode = mode === 'baseline'
    ? (counts.ERROR === 0 && counts.UNEXPECTED_PASS === 0 && counts.FAIL === 0 ? 0 : 1)
    : (counts.ERROR === 0 && counts.FAIL === 0 ? 0 : 1);

  return { mode, total: results.length, counts, results, exitCode };
}

export function formatSummary(report) {
  const lines = report.results.map(
    (r) => `${r.status.padEnd(15)} ${r.id} [${r.phase}/${r.category}] -> ${r.detail}`,
  );
  const c = report.counts;
  lines.push(
    `\nSUMMARY (${report.mode}): total=${report.total} PASS=${c.PASS} EXPECTED_RED=${c.EXPECTED_RED} FAIL=${c.FAIL} UNEXPECTED_PASS=${c.UNEXPECTED_PASS} ERROR=${c.ERROR}`,
  );
  return lines.join('\n');
}

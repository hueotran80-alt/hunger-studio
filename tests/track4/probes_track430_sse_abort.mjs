/**
 * Track 4.3.0.1 Characterization Probes (Part C): Abort & HTTP Fallback Lifecycles.
 * Reuses probe_runner.mjs via track430_harness.mjs. Zero production edits.
 */
import assert from 'node:assert/strict';
import { parseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import {
  createBarrier,
  waitSettledWithin,
  startSseLoopbackServer,
  createDomlessCopilot,
  withLoopbackFetch,
} from './fixtures_track430_sse.mjs';
import {
  defineTrack430Probe,
  createCharacterizedFailure,
  strictExpectedMatch,
  withBoundedTimeout,
} from './track430_harness.mjs';

export function createTrack430AbortHttpProbes(deps = {}) {
  const parseStream = deps.parseOpenAiSseStream || parseOpenAiSseStream;
  const CopilotClass = deps.AICopilot || undefined;

  return [
    defineTrack430Probe({
      id: 'SSE-ABT-01a',
      phase: '4.3.0',
      suite: 'sse',
      category: 'abort_lifecycle',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const ac = new AbortController();
        const pullEntered = createBarrier();
        let cancelCount = 0;
        const rs = new ReadableStream({
          pull() {
            pullEntered.resolve();
            return new Promise(() => {});
          },
          cancel() {
            cancelCount += 1;
          },
        });
        const parsePromise = parseStream(rs, { signal: ac.signal });
        await withBoundedTimeout(pullEntered.promise, 1000, 'ReadableStream pull never entered');
        ac.abort();
        const err = await withBoundedTimeout(
          parsePromise.then(() => null, (e) => e),
          1000,
          'Native ReadableStream abort hung past watchdog',
        );
        assert.equal(err?.name, 'AbortError');
        assert.equal(cancelCount, 1);
        assert.equal(rs.locked, false);
      },
    }),

    defineTrack430Probe({
      id: 'SSE-ABT-01b',
      phase: '4.3.0',
      suite: 'sse',
      category: 'abort_lifecycle',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const firstSent = createBarrier();
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
          firstSent.resolve();
        });
        const ac = new AbortController();
        const deltas = [];
        let resp = null;
        try {
          resp = await withBoundedTimeout(fetch(`${srv.baseUrl}/sse`, { signal: ac.signal }), 1500);
          await withBoundedTimeout(firstSent.promise, 1000, 'Loopback first SSE event never sent');
          const parsedPromise = parseStream(resp.body, {
            signal: ac.signal,
            onTextDelta: (d) => {
              deltas.push(d);
              if (d === 'first') ac.abort();
            },
          });
          const err = await withBoundedTimeout(
            parsedPromise.then(() => null, (e) => e),
            1000,
            'HTTP loopback abort watchdog fired',
          );
          assert.equal(err?.name, 'AbortError', `Expected AbortError, got ${err?.name}: ${err?.message}`);
          assert.deepEqual(deltas, ['first'], `Unexpected abort deltas: ${JSON.stringify(deltas)}`);
          assert.equal(resp.body.locked, false);
          const closeEv = await srv.waitForResClose(1000);
          assert.equal(closeEv.writableFinished, false, 'Expected server res.close with writableFinished=false');
        } finally {
          await srv.close();
        }
        assert.equal(srv.activeSocketCount, 0);
      },
    }),

    defineTrack430Probe({
      id: 'SSE-ABT-01c',
      phase: '4.3.0',
      suite: 'sse',
      category: 'abort_lifecycle',
      classification: 'preventive',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch(
        'SSE-ABT-01c',
        'adversarial_reader_pending_window',
        (d) => (
          d.readEntered === true
          && d.cancelCalled === true
          && d.signalAborted === true
          && d.settleWindowMs === 60
        ),
      ),
      async run() {
        const ac = new AbortController();
        const readEntered = createBarrier();
        const cancelCalled = createBarrier();
        let cancelCount = 0;
        const adversarialReader = {
          read() {
            readEntered.resolve();
            return new Promise(() => {});
          },
          cancel() {
            cancelCount += 1;
            cancelCalled.resolve();
            return Promise.resolve();
          },
          releaseLock() {},
        };
        const parsePromise = parseStream(adversarialReader, { signal: ac.signal });
        await withBoundedTimeout(readEntered.promise, 100, 'adversarialReader.read() never entered');
        ac.abort();
        await withBoundedTimeout(cancelCalled.promise, 100, 'adversarialReader.cancel() not called after abort');

        const settleWindowMs = 60;
        const settled = await waitSettledWithin(parsePromise, settleWindowMs);
        assert.equal(ac.signal.aborted, true);
        assert.equal(cancelCount, 1);

        if (settled.status === 'rejected') {
          if (settled.error?.name === 'AbortError') return;
          throw settled.error;
        }
        if (settled.status === 'pending') {
          throw createCharacterizedFailure({
            probeId: 'SSE-ABT-01c',
            kind: 'adversarial_reader_pending_window',
            message: `PENDING_AFTER_ABORT_WINDOW: adversarial custom reader stayed pending past ${settleWindowMs}ms`,
            actual: 'PENDING_AFTER_ABORT_WINDOW',
            expected: 'AbortError',
            details: {
              readEntered: true,
              cancelCalled: true,
              signalAborted: true,
              settleWindowMs,
            },
          });
        }
        assert.fail(`Unexpected resolution outcome from aborted custom reader: ${JSON.stringify(settled.value)}`);
      },
    }),

    defineTrack430Probe({
      id: 'SSE-ABT-02',
      phase: '4.3.0',
      suite: 'sse',
      category: 'abort_lifecycle',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const reqArrived = createBarrier();
        const srv = await startSseLoopbackServer(async () => {
          reqArrived.resolve();
          // Leave the response open until the client aborts.
        });
        const copilot = createDomlessCopilot({ CopilotClass });
        try {
          await withLoopbackFetch(srv.baseUrl, async () => {
            const p = copilot.sendPrompt('hi');
            await withBoundedTimeout(reqArrived.promise, 1000, 'Pre-headers request never arrived');
            copilot.stopGeneration();
            const out = await withBoundedTimeout(p, 1000, 'Abort before headers hung past watchdog');
            assert.equal(out.ok, false);
            assert.equal(out.aborted, true);
          });
          assert.equal(srv.headersSentCount, 0, 'No response headers should be sent before abort');
          const closeEv = await srv.waitForResClose(1000);
          assert.equal(closeEv.writableFinished, false, 'Abort before headers must close response unfinished');
        } finally {
          await srv.close();
        }
        assert.equal(srv.activeSocketCount, 0);
      },
    }),

    defineTrack430Probe({
      id: 'SSE-HTTP-01',
      phase: '4.3.0',
      suite: 'sse',
      category: 'http_fallback',
      classification: 'runtime',
      expectRed: false,
      async run() {
        let mode = 'json';
        const srv = await startSseLoopbackServer(async (_req, res) => {
          if (mode === 'json') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'JSON_OK' } }] }));
            return;
          }
          if (mode === '429') {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '3' });
            res.end(JSON.stringify({ error: { message: 'Rate limited 429' } }));
            return;
          }
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('Upstream Unavailable');
        });
        const copilot = createDomlessCopilot({ CopilotClass });
        try {
          await withLoopbackFetch(srv.baseUrl, async () => {
            const jsonRes = await copilot._callProxyAPI('openai', 'hello');
            assert.equal(jsonRes.explanation, 'JSON_OK');
            assert.equal(jsonRes._streamed, undefined);

            mode = '429';
            await assert.rejects(
              () => copilot._callProxyAPI('openai', 'hello'),
              (e) => /Rate limited 429/.test(e.message),
            );

            mode = '503';
            await assert.rejects(
              () => copilot._callProxyAPI('openai', 'hello'),
              (e) => /HTTP 503/.test(e.message),
            );
          });
        } finally {
          await srv.close();
        }
        assert.equal(srv.activeSocketCount, 0);
      },
    }),
  ];
}

export const TRACK430_ABORT_HTTP_PROBES = createTrack430AbortHttpProbes();
